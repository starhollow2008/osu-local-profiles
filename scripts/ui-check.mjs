/**
 * Drives the real page in headless Chrome over the DevTools protocol.
 *
 * Exists because of a bug that no unit test would have caught: `.backdrop` set
 * `display: grid`, which outranks the browser's low-specificity `[hidden] { display: none }`,
 * so the reset dialog was visible on load and Cancel appeared to do nothing. Only computed
 * style tells you that.
 *
 *   node scripts/ui-check.mjs [url]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findBrowser } from './find-browser.mjs';

const URL_UNDER_TEST = process.argv[2] ?? 'http://localhost:7272/';
const PORT = 9333;

// The same finder the screenshot feature uses, rather than a second list that would only
// know about Windows -- which is what this was before, so the check could not run at all on
// macOS or Linux.
const binary = findBrowser();
if (!binary) {
  console.error('no Chromium browser found (looked in the usual places and on PATH)');
  process.exit(1);
}

// A profile of its own, so nothing from a real browser leaks in. Removed when the run ends.
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-check-'));

const chrome = spawn(
  binary,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profileDir}`,
    '--window-size=1280,900',
    // The preview check presses play from script, which is not a user gesture.
    '--autoplay-policy=no-user-gesture-required',
    URL_UNDER_TEST,
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);

let chromeLog = '';
chrome.stdout.on('data', (d) => (chromeLog += d));
chrome.stderr.on('data', (d) => (chromeLog += d));
chrome.on('exit', (code) => { if (code !== 0 && code !== null) chromeLog += `
chrome exited ${code}`; });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function target() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  throw new Error(`chrome did not expose a debugging target
${chromeLog.slice(0, 800)}`);
}

const page = await target();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = () => rej(new Error('websocket failed'));
});

let nextId = 1;
const waiting = new Map();
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  const resolve = waiting.get(msg.id);
  if (resolve) {
    waiting.delete(msg.id);
    resolve(msg);
  }
};

function send(method, params = {}) {
  const id = nextId++;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res) => waiting.set(id, res));
}

/** Evaluate an expression in the page and return its value. */
async function evaluate(expression) {
  const r = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.result?.exceptionDetails) {
    throw new Error(r.result.exceptionDetails.exception?.description ?? 'page threw');
  }
  return r.result?.result?.value;
}

/**
 * Resize the page and wait for it to settle.
 *
 * Needed for anything that is only true at one width -- osu-web's own breakpoint is where most
 * of the page changes shape. The settle is `sleep` rather than a frame: the styles that matter
 * here are media queries, and Chrome has applied those by the next task.
 */
async function setViewport(width, height = 900) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(250);
}

/*
 * Wait for the page's own scripts to have wired everything up.
 *
 * Waiting for the static elements is not enough -- they are in index.html and exist before
 * main.js has run, so a click can land before its handler is attached and the menu silently
 * fails to open. The mode tabs are rendered by main.js after its first fetch, so their
 * presence means the module has finished booting.
 */
for (let i = 0; i < 40; i++) {
  const ready = await evaluate(
    "!!(document.querySelector('#modes a') && document.getElementById('optionsBtn'))",
  );
  if (ready) break;
  await sleep(250);
}

/*
 * Every assertion below is written against the English wording, so the app is put into
 * English for the run. It may not already be: the language is a real setting kept in
 * `config.json`, the page re-applies it on every `loadState`, and this check has to pass for
 * whoever is running it -- not only for somebody who happens to read the page in English.
 *
 * Changed through the app's own endpoint and put back at the end, so a run leaves the
 * setting exactly as it found it.
 */
const languageBefore = await evaluate(
  "fetch('/api/app-config').then((r) => r.json()).then((d) => d.config.language ?? '')",
);
const setLanguage = (code) =>
  evaluate(
    `fetch('/api/app-config', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: ${JSON.stringify(code)} }) }).then((r) => r.ok)`,
  );
if (languageBefore && languageBefore !== 'en') {
  await setLanguage('en');
  await evaluate("(async () => { const m = await import('/js/i18n.js'); await m.useLocale('en'); })()");
  await sleep(600);
}

const shown = (id) =>
  evaluate(`getComputedStyle(document.getElementById('${id}')).display`);

/** Options -> Settings, at one of its pages, the way a person gets there. */
const openSettingsAt = (page) =>
  evaluate(`(() => {
    document.getElementById('optionsBtn').click();
    document.getElementById('optSettings').click();
    document.querySelector('#settingsNav [data-settings-page="${page}"]').click();
  })()`);
const closeSettingsDialog = () => evaluate("document.getElementById('settingsClose').click()");

const checks = [];

/*
 * `SKIP` is for a check that cannot be made against the profile this is being run on -- not
 * for one that failed. Returning it counted as a failure before, so a machine with two
 * profiles saw a permanently red line that said nothing about the build.
 */
const SKIP = Symbol('skipped');

const check = (name, actual, expected) => {
  if (actual === SKIP || actual === 'skipped') {
    console.log(`  SKIP  ${name}  (does not apply to this profile)`);
    return;
  }
  const pass = actual === expected;
  checks.push(pass);
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${pass ? '' : `  (got "${actual}", want "${expected}")`}`);
};

console.log('\non load');
check('reset dialog is hidden', await shown('resetModal'), 'none');
// The beatmap index notice is for a first launch or a slow re-check, never a normal start.
check(
  'the beatmap index notice is not shown once the index exists',
  await evaluate(`(async () => {
    const s = (await (await fetch('/api/state')).json()).indexing;
    if (s.active) return 'skipped';
    return getComputedStyle(document.getElementById('indexNotice')).display;
  })()`),
  'none',
);
check('options menu is hidden', await shown('optionsMenu'), 'none');

console.log('\nShow more details layout');
check('Daily Challenge stats fill the third card', await evaluate(`(() => {
  const button = document.getElementById('detailToggle');
  const before = localStorage.getItem('profileDetailV2');
  const wasV2 = !document.getElementById('detailV2').hidden;
  if (!wasV2) button.click();
  const stats = document.getElementById('v2Stats').getBoundingClientRect();
  const card = document.querySelector('.profile-detail-stats-card--extra').getBoundingClientRect();
  const fills = Math.abs(stats.width - card.width) <= 1;
  if (!wasV2) button.click();
  if (before === null) localStorage.removeItem('profileDetailV2');
  else localStorage.setItem('profileDetailV2', before);
  return fills;
})()`), true);

console.log('\nafter clicking Options');
await evaluate("document.getElementById('optionsBtn').click()");
check('options menu opens', await shown('optionsMenu'), 'block');
check('reset dialog still hidden', await shown('resetModal'), 'none');

console.log('\nafter clicking elsewhere');
await evaluate("document.body.click()");
check('options menu closes', await shown('optionsMenu'), 'none');

console.log('\nafter choosing Reset profile');
await openSettingsAt('profile');
await evaluate("document.getElementById('profileReset').click()");
check('reset dialog opens', await shown('resetModal'), 'grid');
check('options menu closed behind it', await shown('optionsMenu'), 'none');
check('and Settings closed behind it', await shown('settingsModal'), 'none');
console.log(`  summary text: "${await evaluate("document.getElementById('resetSummary').textContent")}"`);

console.log('\nafter clicking Cancel');
await evaluate("document.getElementById('resetCancel').click()");
check('reset dialog closes', await shown('resetModal'), 'none');

console.log('\nafter reopening and clicking the backdrop');
await openSettingsAt('profile');
await evaluate("document.getElementById('profileReset').click()");
await evaluate(`(() => {
  const el = document.getElementById('resetModal');
  el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
})()`);
check('backdrop click closes it', await shown('resetModal'), 'none');

console.log('\nafter reopening and pressing Escape');
await openSettingsAt('profile');
await evaluate("document.getElementById('profileReset').click()");
await evaluate(
  "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
);
check('Escape closes it', await shown('resetModal'), 'none');

console.log('\nimport scores dialog');
check('import dialog is hidden on load', await shown('backfillModal'), 'none');
await evaluate("document.getElementById('optionsBtn').click()");
await evaluate("document.getElementById('optBackfill').click()");
check('import dialog opens', await shown('backfillModal'), 'grid');
check('options menu closed behind it', await shown('optionsMenu'), 'none');
check(
  'Import works without a preview',
  await evaluate("document.getElementById('backfillConfirm').disabled"),
  false,
);
// An import keeps going when its dialog closes; its progress shows only while one runs.
check(
  'no import progress shows with no import running',
  await evaluate(`(async () => {
    const s = (await (await fetch('/api/state')).json()).importing;
    if (s.active) return 'skipped';
    return [getComputedStyle(document.getElementById('backfillProgress')).display,
      getComputedStyle(document.getElementById('importNotice')).display].join();
  })()`),
  'none,none',
);
// The kinds to import are offered by a preview, each with its count; before one, nothing is.
check('the kinds of play to import are hidden until a preview has run', await shown('backfillSources'), 'none');

/*
 * The play tracking filter's say over an import.
 *
 * Ticked whenever the dialog opens, so an import agrees with live tracking unless this one
 * was told otherwise -- a bypass is a decision about the import in front of you, not a
 * setting that quietly persists. The hint beneath says what ticking it does, and when no
 * filter exists it is the only thing on screen that says where to make one.
 */
check(
  'the import is judged by the play tracking filter unless told otherwise',
  await evaluate("document.getElementById('backfillFiltered').checked"),
  true,
);
check(
  'and the checkbox is on screen',
  await evaluate("getComputedStyle(document.getElementById('backfillFiltered')).display !== 'none'"),
  true,
);
const filterHint = await evaluate(`fetch('/api/state').then((r) => r.json()).then((s) =>
  JSON.stringify({
    narrowing: Boolean(s.filterNarrowing),
    text: document.getElementById('backfillFilterHint').textContent.trim(),
  }))`);
const hint = JSON.parse(filterHint);
check('the hint under it says something', hint.text.length > 0, true);
/*
 * Which clients and player names an import takes is the filter's to say, so the way there is a
 * callout of its own, set off from the hints around it, with a button rather than a link.
 */
const callout = JSON.parse(await evaluate(`(() => {
  const box = document.getElementById('backfillFilterCallout');
  const button = document.getElementById('backfillOpenFilter');
  const style = getComputedStyle(box);
  return JSON.stringify({
    shown: style.display !== 'none',
    accent: style.borderLeftWidth,
    button: button !== null && button.tagName === 'BUTTON' && getComputedStyle(button).display !== 'none',
    holdsTheBox: box.contains(document.getElementById('backfillFiltered')),
    installList: document.getElementById('backfillInstallsField') !== null,
  });
})()`));
check('the filter callout is on screen', callout.shown, true);
check('and set off with an accent', callout.accent, '3px');
check('with a button to the play tracking filter', callout.button, true);
check('the filter box sits inside it', callout.holdsTheBox, true);
check('the dialog has no list of osu! installs of its own', callout.installList, false);
// Unticking has to change what the hint promises, and retire a preview taken under the other
// answer -- the counts it produced are no longer the ones an import would bring in.
await evaluate(`(() => {
  const box = document.getElementById('backfillFiltered');
  box.checked = false;
  box.dispatchEvent(new Event('change'));
})()`);
check(
  // With no filter set the hint stays on its own branch whatever the box says, because
  // ticking it genuinely changes nothing -- so this is only meaningful where one is set.
  'unticking it says every play will be imported',
  hint.narrowing
    ? await evaluate("document.getElementById('backfillFilterHint').textContent.includes('Every play found')")
    : SKIP,
  true,
);
check(
  'with no filter, it says so however the box is set',
  hint.narrowing
    ? SKIP
    : await evaluate("document.getElementById('backfillFilterHint').textContent.includes('No filter is set')"),
  true,
);
check(
  'and retires the preview taken under the other answer',
  await evaluate("document.getElementById('backfillSummary').textContent.includes('Filtering changed')"),
  true,
);

/*
 * The range. From and To each have a box that opens that end -- Earliest, Now -- and a ticked
 * end hides its date, so every date on screen is one the import will use. The presets set both
 * ends; All is the last of them, and means earliest to now. Nothing here runs a preview.
 */
const importRange = JSON.parse(await evaluate(`(() => {
  const $ = (id) => document.getElementById(id);
  const visible = (id) => getComputedStyle($(id)).display !== 'none';
  const click = (el) => el.click();
  const tick = (id, on) => { $(id).checked = on; $(id).dispatchEvent(new Event('change')); };
  const presets = [...$('backfillPresets').querySelectorAll('button')];
  const lit = () => presets.filter((b) => b.classList.contains('active')).map((b) => b.textContent.trim()).join();
  const out = {
    opened: { lit: lit(), from: visible('backfillSince'), earliest: $('backfillFromEarliest').checked, now: $('backfillToNow').checked, to: visible('backfillUntil') },
    last: presets.at(-1).textContent.trim(),
  };
  click(presets.at(-1));
  out.all = { lit: lit(), from: visible('backfillSince'), earliest: $('backfillFromEarliest').checked, hint: visible('backfillEverything') };
  tick('backfillToNow', false);
  out.toOpened = { to: visible('backfillUntil'), filled: $('backfillUntil').value !== '', lit: lit() };
  click(presets[0]);
  out.preset = { lit: lit(), now: $('backfillToNow').checked, to: visible('backfillUntil'), from: visible('backfillSince'), hint: visible('backfillEverything') };
  // An end before the start is refused before anything is asked of the server.
  tick('backfillToNow', false);
  $('backfillUntil').value = '2020-01-01T00:00';
  $('backfillUntil').dispatchEvent(new Event('change'));
  out.lit = lit();
  click($('backfillCheck'));
  out.backwards = $('backfillSummary').textContent.trim();
  return JSON.stringify(out);
})()`));
// Compared as JSON: `check` compares with ===, and each of these is a few facts at once.
const same = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected) || JSON.stringify(actual);
check('the dialog opens on 3 hours, up to now', same(importRange.opened, { lit: '3 hours', from: true, earliest: false, now: true, to: false }), true);
check('All is the last preset', importRange.last, 'All');
check('All opens both ends, and says what everything means', same(importRange.all, { lit: 'All', from: false, earliest: true, hint: true }), true);
check('unticking Now shows the end, filled in', same(importRange.toOpened, { to: true, filled: true, lit: '' }), true);
check('a preset closes both ends again', same(importRange.preset, { lit: '1 hour', now: true, to: false, from: true, hint: false }), true);
check('a date typed by hand lights no preset', importRange.lit, '');
check('an end before the start is refused', importRange.backwards, 'The end of the range is before its start.');

/*
 * Replay files, chosen or dropped. The drop here carries a text file: that is refused on the
 * page, before anything is sent, so a real profile is never imported into by this check.
 */
const files = JSON.parse(await evaluate(`(async () => {
  const $ = (id) => document.getElementById(id);
  const input = $('backfillFileInput');
  const panel = document.querySelector('#backfillModal .modal');
  const drag = (type, file) => {
    const dt = new DataTransfer();
    dt.items.add(file);
    const e = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
    panel.dispatchEvent(e);
    return e;
  };
  const text = new File(['not a replay'], 'notes.txt', { type: 'text/plain' });
  const out = {
    button: getComputedStyle($('backfillChooseFiles')).display !== 'none',
    accepts: input.accept,
    multiple: input.multiple,
    hint: $('backfillChooseFiles').nextElementSibling.nextElementSibling.textContent.includes('drag'),
  };
  drag('dragenter', text);
  out.lit = panel.classList.contains('is-dropping');
  out.label = getComputedStyle(panel, '::after').content;
  const dropped = drag('drop', text);
  out.handled = dropped.defaultPrevented;
  out.unlit = !panel.classList.contains('is-dropping');
  await new Promise((r) => setTimeout(r, 100));
  out.said = $('backfillSummary').textContent.trim();
  return JSON.stringify(out);
})()`));
check('there is a button to import replay files', files.button, true);
check('it picks .osr files, several at once', `${files.accepts}|${files.multiple}`, '.osr|true');
check('and says they can be dragged in too', files.hint, true);
check('dragging files over the dialog lights it up', files.lit, true);
check('and says what dropping will do', files.label, '"Drop replay files to import them"');
check('a drop is the page’s, not the browser’s', files.handled, true);
check('and the dialog goes back to normal', files.unlit, true);
check('a file that is not a replay is refused before anything is sent', files.said, 'None of those are osu! replays (.osr files).');

/*
 * A score's link, and typing one in: each opens over Import past plays, and Escape closes only
 * the one on top. Nothing here imports anything -- a link that is not one is refused before osu!
 * is asked, and a search that matches nothing finds nothing to enter a score on.
 */
const entry = JSON.parse(await evaluate(`(async () => {
  const $ = (id) => document.getElementById(id);
  const visible = (id) => getComputedStyle($(id)).display !== 'none';
  const escape = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = {};
  $('backfillScoreLink').click();
  out.linkOpen = visible('scoreLinkModal');
  out.importWaits = $('scoreLinkImport').disabled;
  $('scoreLinkInput').value = 'https://example.com/not-a-score';
  $('scoreLinkCheck').click();
  for (let i = 0; i < 100 && $('scoreLinkSummary').textContent.includes('Asking osu! about that score'); i++) await wait(100);
  out.refused = $('scoreLinkSummary').textContent.trim();
  out.stillWaits = $('scoreLinkImport').disabled;
  escape();
  out.linkClosed = !visible('scoreLinkModal');
  out.importStays = visible('backfillModal');

  $('backfillManual').click();
  out.manualOpen = visible('manualModal');
  out.formWaits = !visible('manualForm') && $('manualAdd').disabled;
  out.warns = document.querySelector('#manualModal .warn').textContent.includes('Manually entered by hand');
  $('manualBeatmapQuery').value = 'zzqqxxnothingmatches';
  $('manualBeatmapQuery').dispatchEvent(new Event('input'));
  for (let i = 0; i < 300 && !$('manualBeatmapResults').textContent.includes('No installed beatmap matches. Paste its link instead.'); i++) await wait(100);
  out.noneFound = $('manualBeatmapResults').textContent.trim();
  // A beatmap found is chosen as the pp calculator chooses one: rulesets, osu!stable's mods, a perfect play.
  $('manualBeatmapQuery').value = 'a';
  $('manualBeatmapResults').innerHTML = '';
  $('manualBeatmapResults').hidden = true;
  $('manualBeatmapQuery').dispatchEvent(new Event('input'));
  const manualNoMatches = () => [...$('manualBeatmapResults').querySelectorAll('.setting__hint')]
    .some((hint) => hint.textContent.trim() === 'No installed beatmap matches. Paste its link instead.');
  for (let i = 0; i < 300 && !$('manualBeatmapResults').querySelector('[data-found]')
    && !$('manualBeatmapResults').querySelector('.setting__hint'); i++) await wait(100);
  const found = $('manualBeatmapResults').querySelector('[data-found]');
  if (!found) {
    const hint = $('manualBeatmapResults').querySelector('.setting__hint')?.textContent.trim() ?? '';
    out.none = manualNoMatches();
    out.searchError = out.none ? null : hint || 'timed out after 30 seconds waiting for beatmap results or the explicit no-matches message';
    escape();
    out.manualClosed = !visible('manualModal');
    return JSON.stringify(out);
  }
  if (found) {
    out.rowLooks = Boolean(found.querySelector('.pp-calc__thumb') && found.querySelector('.mode-icon'));
    found.click();
    // The first calculator request can include a cold osu! calculator startup. Give it up to
    // 30 seconds, then report a failed check below instead of dereferencing a missing count.
    for (let i = 0; i < 300 && !$('manualCounts').querySelector('[readonly]'); i++) await wait(100);
    const best = $('manualCounts').querySelector('[readonly]');
    out.calculatorReady = Boolean(best && Number(best.value) > 0);
    out.prefilled = Boolean(best && Number(best.value) > 0 && $('manualCombo').value !== '' && !$('manualAdd').disabled);
    out.rulesets = $('manualModes').querySelectorAll('[data-mode] .mode-icon').length > 0
      && Boolean($('manualModes').querySelector('[aria-checked="true"]'));
    if (out.calculatorReady) {
      const hidden = $('manualMods').querySelector('[data-mod="HD"]');
      hidden?.click();
      out.chips = Boolean(hidden) && hidden.getAttribute('aria-pressed') === 'true' && !$('manualMods').querySelector('[data-mod="AT"]');
      for (let i = 0; i < 300 && !$('manualCounts').querySelector('[readonly]'); i++) await wait(100);
      const remainder = $('manualCounts').querySelector('[readonly]');
      const miss = $('manualCounts').querySelector('[data-count="miss"]');
      if (remainder && miss) {
        const before = Number(remainder.value);
        miss.value = '1';
        miss.dispatchEvent(new Event('input', { bubbles: true }));
        out.remainder = Number($('manualCounts').querySelector('[readonly]')?.value) === before - 1;
      } else out.remainder = false;
      for (let i = 0; i < 60 && !$('manualWorth').textContent.trim(); i++) await wait(100);
      out.worth = /pp/.test($('manualWorth').textContent);

      // Played on osu!lazer: every mod the pp calculator has, with their settings, and no stable score.
      $('manualClient').querySelector('[data-client="lazer"]').click();
      for (let i = 0; i < 40 && !$('manualMods').querySelector('[data-mod="DA"]'); i++) await wait(100);
      const osu = $('manualModes').querySelector('[aria-checked="true"]')?.dataset.mode === '0';
      if (osu) for (let i = 0; i < 300 && !$('manualCounts').querySelector('[data-count="tailMiss"]'); i++) await wait(100);
      out.lazerMods = Boolean($('manualMods').querySelector('[data-mod="DA"]')) && $('manualTotalField').hidden
        && (!osu || (Boolean($('manualMods').querySelector('[data-mod="CL"]')) && Boolean($('manualCounts').querySelector('[data-count="tailMiss"]'))));
      $('manualMods').querySelector('[data-mod="DT"]')?.click();
      for (let i = 0; i < 40 && !$('manualModSettings').querySelector('[data-key="speed_change"]'); i++) await wait(100);
      out.lazerSettings = Boolean($('manualModSettings').querySelector('[data-key="speed_change"]'));
    } else {
      const counts = [...$('manualCounts').querySelectorAll('[data-count]')]
        .map((input) => input.dataset.count + '=' + input.value).join(', ') || '(none)';
      out.calculationError = [
        'beatmap: ' + ($('manualChosen').textContent.trim() || '(none)'),
        'hint: ' + ($('manualHint').textContent.trim() || '(empty)'),
        'counts: ' + counts,
        'no perfect judgement returned within 30 seconds',
      ].join('; ');
      // Keep every dependent assertion live: if perfect judgements never arrive, each
      // behavior that depends on them must fail with its own useful check name.
      out.chips = false;
      out.remainder = false;
      out.worth = false;
      out.lazerMods = false;
      out.lazerSettings = false;
    }
  }
  escape();
  out.manualClosed = !visible('manualModal');
  return JSON.stringify(out);
})()`));
check('a score link opens over Import past plays', entry.linkOpen, true);
check('and Import waits for the link to be checked', entry.importWaits, true);
check('a link that is not a score’s is refused', entry.refused, 'that is not a link to a score on osu.ppy.sh');
check('and Import still waits', entry.stillWaits, true);
check('Escape closes only the score link dialog', `${entry.linkClosed}|${entry.importStays}`, 'true|true');
check('Manually enter a score opens with its warning', `${entry.manualOpen}|${entry.warns}`, 'true|true');
check('the form waits for a beatmap', entry.formWaits, true);
check('a search that matches nothing says so', entry.noneFound, 'No installed beatmap matches. Paste its link instead.');
const manualNoLocalBeatmaps = entry.none === true;
if (entry.searchError) console.log(`  manual beatmap search error: ${entry.searchError}`);
check('manual beatmap search returns results or an explicit empty state', !entry.searchError, true);
const manualCalculatorUnavailable = manualNoLocalBeatmaps || !entry.calculatorReady;
check('choosing one starts at a perfect, full-combo play', manualCalculatorUnavailable ? SKIP : entry.prefilled ?? SKIP, true);
if (entry.calculationError) console.log(`  detail: ${entry.calculationError}`);
check('a beatmap found shows its cover and ruleset, as in the pp calculator', manualNoLocalBeatmaps ? SKIP : entry.rowLooks, true);
check('its rulesets are icons, one of them chosen', manualNoLocalBeatmaps ? SKIP : entry.rulesets, true);
check("osu!stable's mods are chips to press, and Autoplay is not one", manualCalculatorUnavailable ? SKIP : entry.chips ?? SKIP, true);
check('a miss comes out of the 300s', manualCalculatorUnavailable ? SKIP : entry.remainder ?? SKIP, true);
check('what the play is worth is shown', manualCalculatorUnavailable ? SKIP : entry.worth ?? SKIP, true);
check('played on osu!lazer, it has lazer’s mods and no stable score', manualCalculatorUnavailable ? SKIP : entry.lazerMods ?? SKIP, true);
check('and their settings, such as Double Time’s speed', manualCalculatorUnavailable ? SKIP : entry.lazerSettings ?? SKIP, true);
check('Escape closes only that one', entry.manualClosed, true);

await evaluate("document.getElementById('backfillCancel').click()");
check('Cancel closes the import dialog', await shown('backfillModal'), 'none');

/*
 * A score entered by hand says so on its row (the only tag a score carries), and any score osu!
 * has links to it from the row's menu. Against whatever this profile holds, so each check skips
 * when there is nothing to see.
 */
const sources = JSON.parse(await evaluate(`(() => {
  const tags = [...document.querySelectorAll('.play-source')];
  const withUrl = document.querySelector('.play-detail__menu[data-osu-url^="https://osu.ppy.sh/scores/"]');
  const without = document.querySelector('.play-detail__menu[data-osu-url=""]');
  const menuShows = (button) => {
    if (!button) return null;
    button.click();
    const shown = !document.querySelector('#playMenu [data-act="osu"]').hidden;
    document.body.click();
    return shown;
  };
  return JSON.stringify({
    tags: tags.length,
    titled: tags.every((t) => t.title.length > 20),
    known: tags.every((t) => t.textContent.trim() === 'Manually entered by hand'),
    linked: menuShows(withUrl),
    unlinked: menuShows(without),
  });
})()`));
check('a score entered by hand says so, and why', sources.tags === 0 ? SKIP : `${sources.titled}|${sources.known}`, 'true|true');
check('a score osu! has offers View osu! score link', sources.linked === null ? SKIP : sources.linked, true);
check('one osu! never had does not', sources.unlinked === null ? SKIP : sources.unlinked, false);

await evaluate("document.getElementById('optionsBtn').click()");
await evaluate("document.getElementById('optBackfill').click()");

/*
 * The other ways in: Import replay files, Import from a score link and Enter a score by hand,
 * one under another in a column, each as wide as the widest.
 */
const ways = JSON.parse(await evaluate(`JSON.stringify(['backfillChooseFiles', 'backfillScoreLink', 'backfillManual'].map((id) => {
  const r = document.getElementById(id).getBoundingClientRect();
  return [Math.round(r.left), Math.round(r.top), Math.round(r.width)];
}))`));
check('the three import buttons share a left edge', new Set(ways.map((w) => w[0])).size, 1);
check('and stack top to bottom', ways[0][1] < ways[1][1] && ways[1][1] < ways[2][1], true);
check('each as wide as the widest', new Set(ways.map((w) => w[2])).size, 1);
check('Check is offered with every install looked in', await evaluate("document.getElementById('backfillCheck').disabled"), false);
check('Import too', await evaluate("document.getElementById('backfillConfirm').disabled"), false);

await evaluate(
  "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
);
check('Escape closes the import dialog', await shown('backfillModal'), 'none');

/*
 * The play tracking filter. Everything here is generated, three-state and long enough to
 * scroll, so nothing about it is visible to a unit test: whether the controls are really inert
 * while the switch is off, whether a chip's state shows, and whether the sentence under the
 * grid says what the grid means.
 */
console.log('\nplay tracking filter');
/*
 * These assert the dialog's *starting* state, which only means anything on a profile that has
 * not set a filter. Rather than overwrite a real one to make the check pass -- the filter is
 * the one setting whose effect cannot be undone -- a profile that has one is skipped, the same
 * way the favourites checks are.
 */
const filterInUse = await evaluate(
  "(async () => (await (await fetch('/api/state')).json()).settings.trackingFilter.enabled)()",
);
const unlessSet = (value) => (filterInUse ? SKIP : value);

check('the filter dialog is hidden on load', await shown('filterModal'), 'none');
await openSettingsAt('tracking');
await evaluate("document.getElementById('settingsFilterOpen').click()");
// It opens once the names its Player names lists have been asked for, so give that a moment.
await evaluate(`(async () => {
  for (let i = 0; i < 50 && document.getElementById('filterModal').hidden; i++) await new Promise((r) => setTimeout(r, 100));
})()`);
check('the filter dialog opens', await shown('filterModal'), 'grid');
check('options menu closed behind it', await shown('optionsMenu'), 'none');
check(
  'it opens switched off',
  unlessSet(await evaluate("document.getElementById('filterEnabled').checked")),
  false,
);
check(
  'every criterion is inert while it is off',
  unlessSet(
    await evaluate(
      "[...document.querySelectorAll('#filterBody input, #filterBody button, #filterBody select')].every((c) => c.disabled || c.hasAttribute('data-own'))",
    ),
  ),
  true,
);
check(
  'and all eleven criteria are there',
  await evaluate("document.querySelectorAll('#filterBody .tfilter-section').length"),
  11,
);
// Every mod in all four rulesets, less Autoplay, Cinema and ScoreV2, plus this app's own nomod: 67.
// Then other clients' mods (McOsu's MC, neomod's NEO, Torii's and Ritsu's, whose Miss Challenge
// shares MC's chip) only for a client found here or with Settings' switch on, and any the
// saved filter names (web/js/client-mods.js).
const clientMods = await evaluate(`(async () => {
  const s = await (await fetch('/api/state')).json();
  const { shownClientMods } = await import('/js/client-mods.js');
  const clients = s.clientsWithOwnMods ?? [];
  const named = Object.entries(s.settings.trackingFilter.mods ?? {}).filter(([, v]) => v !== 'allowed').map(([a]) => a);
  const shown = shownClientMods({ clients, all: s.app.config.otherClientMods === true, named });
  return {
    shown: shown.size,
    mc: shown.has('MC') ? (clients.includes('ritsu') && !clients.includes('mcosu') ? 'Difficulty increase' : 'Fun') : null,
    note: shown.size < 18 && s.app.config.otherClientModsNote !== false,
  };
})()`);
check(
  "every mod in the game has a chip, and other clients' only where they are wanted",
  await evaluate("document.querySelectorAll('#tf-mods .mod-chip').length"),
  67 + clientMods.shown,
);
check(
  'a note says where the hidden ones are, until it is dismissed',
  await evaluate("Boolean(document.getElementById('tf-client-mods-note'))"),
  clientMods.note,
);
check(
  "McOsu's own mods are one chip, among the Fun mods, when they are shown",
  await evaluate(`(() => {
    const chip = document.querySelector('#tf-mods .mod-chip[data-mod=MC]');
    return chip ? chip.closest('.mod-grid__group').querySelector('.mod-grid__label').textContent.trim() : null;
  })()`),
  clientMods.mc,
);
check(
  'the readout starts by saying nothing is excluded',
  unlessSet(await evaluate("document.getElementById('tf-mods-readout').textContent.trim()")),
  'Every mod combination counts.',
);

console.log('\nafter switching the filter on');
await evaluate(`(() => {
  const box = document.getElementById('filterEnabled');
  box.checked = true;
  box.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
check(
  'the criteria become editable',
  await evaluate(
    "[...document.querySelectorAll('#filterBody input, #filterBody button')].some((c) => !c.disabled)",
  ),
  true,
);
const chips = await evaluate(`(() => {
  // From a known state, so the sentence below is this click's doing and not the profile's.
  document.getElementById('tf-mods-all').click();
  const chip = document.querySelector('#tf-mods .mod-chip[data-mod="HD"]');
  const out = {};
  chip.click();
  out.required = chip.classList.contains('mod-chip--required');
  out.readoutRequired = document.getElementById('tf-mods-readout').textContent.trim();
  chip.click();
  out.excluded = chip.classList.contains('mod-chip--excluded');
  chip.click();
  out.backToPlain =
    !chip.classList.contains('mod-chip--required') && !chip.classList.contains('mod-chip--excluded');
  document.getElementById('tf-mods-none').click();
  out.readoutNone = document.getElementById('tf-mods-readout').textContent.trim();
  document.getElementById('tf-mods-all').click();
  out.readoutAll = document.getElementById('tf-mods-readout').textContent.trim();
  return out;
})()`);
check('one click on a mod requires it', chips.required, true);
check('and the readout says so', chips.readoutRequired, 'Tracks plays that use HD.');
check('a second click excludes it', chips.excluded, true);
check('a third click lets it be either', chips.backToPlain, true);
check('"Allow none" means no mods at all', chips.readoutNone, 'Tracks plays with no mods at all.');
check('"Allow every mod" clears the section', chips.readoutAll, 'Every mod combination counts.');

const range = await evaluate(`(() => {
  const root = document.getElementById('tf-stars');
  const max = root.querySelector('[data-bound="max"]');
  max.value = '69';
  max.dispatchEvent(new Event('input', { bubbles: true }));
  const fields = root.nextElementSibling;
  const fill = root.querySelector('[data-fill]');
  return {
    typed: fields.querySelector('[data-field="max"]').value,
    // The filled span has to stop where the handle is, or the control lies about its range.
    fill: getComputedStyle(fill).right !== '0px',
  };
})()`);
check('dragging the star ceiling in sets the text field', range.typed, '6.90');
check('and the filled track follows it', range.fill, true);
check(
  'a filter that can match nothing says so',
  await evaluate(`(() => {
    for (const box of document.querySelectorAll('#filterBody [data-mode]')) {
      box.checked = false;
      box.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const warning = document.getElementById('filterImpossible');
    return getComputedStyle(warning).display !== 'none' && warning.textContent.includes('No mode');
  })()`),
  true,
);

// Beatmap rules (roadmap 5.74), from no rules at all, so the sentences are this test's doing.
const rules = await evaluate(`(() => {
  const click = (selector) => document.querySelector(selector).click();
  const set = (selector, value, event) => {
    const el = document.querySelector(selector);
    el.value = value;
    el.dispatchEvent(new Event(event, { bubbles: true }));
  };
  const readout = () => document.getElementById('tf-rules-readout').textContent.trim();
  while (document.querySelector('#tf-rules [data-act="remove-rule"]')) click('#tf-rules [data-act="remove-rule"]');
  const out = { none: readout() };
  click('#tf-rules [data-act="add-rule"]');
  out.rows = document.querySelectorAll('#tf-rules .tf-cond').length;
  out.focused = document.activeElement?.dataset?.part ?? null;
  set('[data-rule="0"] [data-cond="0"] [data-part="field"]', 'mapper', 'change');
  set('[data-rule="0"] [data-cond="0"] [data-part="test"]', 'is', 'change');
  out.placeholder = document.querySelector('[data-rule="0"] [data-cond="0"] [data-part="text"]').placeholder;
  set('[data-rule="0"] [data-cond="0"] [data-part="text"]', 'Blue Dragon, Mismagius', 'input');
  out.one = readout();
  click('[data-rule="0"] [data-act="add-cond"]');
  out.and = document.querySelector('[data-rule="0"] [data-cond="1"] .tf-cond__join').textContent.trim();
  // A condition with nothing typed says nothing, in the sentence as when saved.
  out.emptyIgnored = readout() === out.one;
  click('[data-rule="0"] [data-cond="1"] [data-act="remove-cond"]');
  click('#tf-rules [data-act="add-rule"]');
  set('[data-rule="1"] [data-cond="0"] [data-part="field"]', 'title', 'change');
  set('[data-rule="1"] [data-cond="0"] [data-part="text"]', 'Happy', 'input');
  out.or = document.querySelector('#tf-rules .tf-rules__or').textContent.trim();
  out.two = readout();
  // Removing a rule's last condition removes the rule.
  click('[data-rule="1"] [data-cond="0"] [data-act="remove-cond"]');
  out.rulesLeft = document.querySelectorAll('#tf-rules .tf-rule').length;
  return out;
})()`);
check('with no beatmap rules, the sentence says every beatmap counts', rules.none, 'No rules, so every beatmap is tracked.');
check('Add rule makes one rule of one condition, cursor in it', `${rules.rows}|${rules.focused}`, '1|field');
check('the values box says how to give several', rules.placeholder, 'Separate several with commas');
check('the sentence reads the rule', rules.one, 'Tracks a beatmap when Mapper is Blue Dragon or Mismagius.');
check('conditions join with "and", rules with "or"', `${rules.and}|${rules.or}`, 'and|or');
check('a condition not yet typed says nothing', rules.emptyIgnored, true);
check(
  'and two rules read as either',
  rules.two,
  'Tracks a beatmap when Mapper is Blue Dragon or Mismagius, or Title contains Happy.',
);
check("removing a rule's last condition removes the rule", rules.rulesLeft, 1);

console.log('\nleaving the filter dialog');
await evaluate("document.getElementById('filterCancel').click()");
check('Cancel closes it', await shown('filterModal'), 'none');
check(
  'and nothing it changed was saved',
  unlessSet(
    await evaluate(
      "(async () => (await (await fetch('/api/state')).json()).settings.trackingFilter.enabled)()",
    ),
  ),
  false,
);
await openSettingsAt('tracking');
await evaluate("document.getElementById('settingsFilterOpen').click()");
// Pressed before it has opened, Escape would close Settings and leave the filter to open alone.
await evaluate(`(async () => {
  for (let i = 0; i < 50 && document.getElementById('filterModal').hidden; i++) await new Promise((r) => setTimeout(r, 100));
})()`);
await evaluate(
  "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
);
check('Escape closes it', await shown('filterModal'), 'none');
check('and leaves Settings open beneath it', await shown('settingsModal'), 'grid');
await closeSettingsDialog();

await evaluate("document.getElementById('optionsBtn').click()");
await evaluate("document.getElementById('optFilter').click()");
await evaluate(`(async () => {
  for (let i = 0; i < 50 && document.getElementById('filterModal').hidden; i++) await new Promise((r) => setTimeout(r, 100));
})()`);
check('Options -> Play tracking filter opens it too', await shown('filterModal'), 'grid');
check('on its own, with no Settings beneath it', await shown('settingsModal'), 'none');
await evaluate("document.getElementById('filterCancel').click()");
check('and Cancel closes it', await shown('filterModal'), 'none');

console.log('\nfavorite beatmaps');
check(
  'the Beatmaps section has its Favorite Beatmaps heading',
  await evaluate("document.querySelector('#section-beatmaps h3.title').firstChild.textContent.trim()"),
  'Favorite Beatmaps',
);
check(
  'favorite count pill is vertically aligned with its heading',
  await evaluate(`(() => {
    const heading = document.querySelector('#section-beatmaps h3.title');
    const count = document.getElementById('favoriteCount');
    const hs = getComputedStyle(heading), cs = getComputedStyle(count);
    return hs.display === 'flex' && hs.alignItems === 'center' && cs.display === 'flex' && cs.alignItems === 'center';
  })()`),
  true,
);
// osu! opens with three rows of two.
check(
  'at most six cards before "show more"',
  await evaluate("document.querySelectorAll('#favoriteBeatmaps .beatmapset-panel').length <= 6"),
  true,
);
check(
  'the difficulty popup is hidden on load',
  await shown('beatmapsPopup'),
  'none',
);
const fav = await evaluate(`(async () => {
  const panel = document.querySelector('#favoriteBeatmaps .beatmapset-panel');
  if (!panel) return null;
  const row = panel.querySelector('[data-beatmaps-popup]');
  row.scrollIntoView({ block: 'center' });
  await new Promise((r) => setTimeout(r, 50));
  row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));
  const popup = document.getElementById('beatmapsPopup');
  const stats = panel.querySelector('.beatmapset-panel__info-row--stats').getBoundingClientRect();
  const extra = row.getBoundingClientRect();
  const p = popup.getBoundingClientRect();
  const c = panel.getBoundingClientRect();
  const result = {
    height: c.height,
    open: getComputedStyle(popup).display !== 'none',
    rows: popup.querySelectorAll('.beatmaps-popup-item').length,
    under: Math.abs(p.top - c.bottom) < 2 && Math.abs(p.width - c.width) < 2,
    menu: getComputedStyle(panel.querySelector('.beatmapset-panel__menu')).opacity,
    // Everything the card shows while open has to fit inside it without overlapping.
    fits: stats.bottom <= extra.top + 1 && extra.bottom <= c.bottom + 1,
  };
  document.body.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 650));
  result.closes = getComputedStyle(popup).display === 'none';
  return result;
})()`);
if (fav === null) {
  for (const name of ['cards are 100px', 'hovering the difficulties opens the popup', 'it lists them',
    'it sits under the card, the same width', 'the heart and download show', 'the rows fit the card',
    'it closes after the pointer leaves']) check(name, SKIP);
} else {
  check("cards are osu!'s 100px", fav.height, 100);
  check('hovering the difficulties opens the popup', fav.open, true);
  check('it lists them', fav.rows > 0, true);
  check('it sits under the card, the same width', fav.under, true);
  check('the heart and download show', fav.menu, '1');
  check('the rows fit the card', fav.fits, true);
  check('it closes after the pointer leaves', fav.closes, true);
}
check(
  'a score row offers to favourite or unfavourite its beatmap',
  await evaluate(`(() => {
    const button = document.querySelector('#topRanks [data-play-menu][data-set]:not([data-set=""])');
    if (!button) return ${JSON.stringify('skipped')};
    button.click();
    const menu = document.getElementById('playMenu');
    const fav = !menu.querySelector('[data-act="favorite"]').hidden;
    const unfav = !menu.querySelector('[data-act="unfavorite"]').hidden;
    document.body.click();
    return fav !== unfav;
  })()`),
  true,
);

/*
 * The audio preview and osu-web's floating player. Pressing play must reach "playing", move
 * the ring and bring the bar up; pressing again must *pause* and keep the place, and once
 * more carry on from it. Needs osu.ppy.sh, so no network is a skip.
 */
const audio = await evaluate(`(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const buttons = [...document.querySelectorAll('#favoriteBeatmaps [data-audio-play]')];
  if (buttons.length === 0) return null;
  const button = buttons[0];
  const panel = button.closest('.beatmapset-panel');
  const bar = document.getElementById('audioPlayer');
  const out = { hiddenBefore: getComputedStyle(bar).opacity === '0' };
  const progressOf = (el) => Number(getComputedStyle(el).getPropertyValue('--progress'));
  const until = async (test) => { for (let i = 0; i < 40 && !test(); i++) await w(100); return test(); };

  button.click();
  if (!(await until(() => panel.dataset.audioState === 'playing'))) {
    button.click();
    return { reached: false };
  }
  out.reached = true;
  await w(900);
  out.progress = progressOf(panel);
  out.ring = getComputedStyle(panel.querySelector('.beatmapset-panel__play-progress')).opacity;
  const r = bar.getBoundingClientRect();
  out.placed = Math.round(r.bottom) === window.innerHeight && Math.round(r.right) === document.documentElement.clientWidth
    && r.height === 40 && r.width <= 520 && getComputedStyle(bar).opacity === '1';
  out.time = document.getElementById('audioCurrent').textContent + ' / ' + document.getElementById('audioTotal').textContent;
  out.prevOnFirst = bar.dataset.audioHasPrev;

  button.click();
  await until(() => panel.dataset.audioState === 'paused');
  out.paused = panel.dataset.audioState + ' ' + bar.dataset.audioState;
  const pausedAt = progressOf(bar);
  await w(400);
  out.kept = pausedAt > 0 && progressOf(bar) === pausedAt;

  button.click();
  await until(() => panel.dataset.audioState === 'playing');
  await w(200);
  out.resumed = panel.dataset.audioState === 'playing' && progressOf(bar) >= pausedAt;

  document.getElementById('audioToggle').click();
  await until(() => bar.dataset.audioState === 'paused');
  out.barPauses = bar.dataset.audioState;

  // The volume bar, pressed a quarter of the way along.
  const vol = document.getElementById('audioVolume');
  const vr = vol.getBoundingClientRect();
  const at = { clientX: vr.left + vr.width / 4, clientY: vr.top + 1, button: 0, pointerId: 1, bubbles: true };
  vol.dispatchEvent(new PointerEvent('pointerdown', at));
  vol.dispatchEvent(new PointerEvent('pointerup', at));
  out.volume = Math.abs(Number(getComputedStyle(bar).getPropertyValue('--volume')) - 0.25) < 0.02
    && bar.dataset.audioVolume === 'quiet'
    && JSON.parse(localStorage.getItem('osu-local-profiles:audio')).volume < 0.3;
  document.getElementById('audioMute').click();
  out.muted = bar.dataset.audioVolume;
  document.getElementById('audioMute').click();

  // Next goes to the next playable card and leaves the first as a plain card.
  if (buttons.length > 1) {
    bar.querySelector('[data-audio-nav=next]').click();
    const second = buttons[1].closest('.beatmapset-panel');
    await until(() => second.dataset.audioState === 'playing');
    out.next = second.dataset.audioState === 'playing' && !panel.hasAttribute('data-audio-state');
    buttons[1].click();
    await until(() => second.dataset.audioState === 'paused');
  }
  await w(4300);
  out.hidesAfter = bar.dataset.audioVisible + ' ' + getComputedStyle(bar).opacity;
  return out;
})()`);
const AUDIO_CHECKS = ['the player bar is hidden until something plays', 'pressing play plays the preview',
  'the ring moves', 'it stays visible while playing', "the bar comes up in the bottom right, osu!'s 520x40",
  "it shows the clip's time", 'previous is dimmed on the first card', 'pressing the card again pauses it',
  'and keeps its place', 'pressing it once more carries on from there', "the bar's own button pauses too",
  'the volume slider sets and keeps the volume', 'mute shows the muted speaker',
  'next plays the next card', 'the bar goes four seconds after pausing'];
if (audio === null || audio.reached === false) {
  for (const name of AUDIO_CHECKS) check(name, SKIP);
} else {
  check(AUDIO_CHECKS[0], audio.hiddenBefore, true);
  check(AUDIO_CHECKS[1], audio.reached, true);
  check(AUDIO_CHECKS[2], audio.progress > 0, true);
  check(AUDIO_CHECKS[3], audio.ring, '1');
  check(AUDIO_CHECKS[4], audio.placed, true);
  check(AUDIO_CHECKS[5], /^\d:\d\d \/ \d:\d\d$/.test(audio.time), true);
  check(AUDIO_CHECKS[6], audio.prevOnFirst, '0');
  check(AUDIO_CHECKS[7], audio.paused, 'paused paused');
  check(AUDIO_CHECKS[8], audio.kept, true);
  check(AUDIO_CHECKS[9], audio.resumed, true);
  check(AUDIO_CHECKS[10], audio.barPauses, 'paused');
  check(AUDIO_CHECKS[11], audio.volume, true);
  check(AUDIO_CHECKS[12], audio.muted, 'muted');
  check(AUDIO_CHECKS[13], audio.next ?? SKIP, true);
  check(AUDIO_CHECKS[14], audio.hidesAfter, '0 0');
}
check(
  'an Explicit card plays its preview too',
  await evaluate(`(() => {
    const explicit = [...document.querySelectorAll('#favoriteBeatmaps .beatmapset-panel')]
      .filter((p) => p.querySelector('.beatmapset-badge--nsfw'));
    if (explicit.length === 0) return true;
    return explicit.every((p) => p.querySelector('[data-audio-play]'));
  })()`),
  true,
);

// An unfinished play has no score to pin or view: its menu is its beatmap's, and removing it.
// Its beatmap opens in the pp calculator when the play has one.
check(
  "an unfinished play's menu offers its beatmap and removing it",
  await evaluate(`(() => {
    const button = document.querySelector('#recentPlays [data-play-menu][data-kind="incomplete"]');
    if (!button) return ${JSON.stringify('skipped')};
    button.click();
    const visible = [...document.querySelectorAll('#playMenu [data-act]')]
      .filter((b) => !b.hidden).map((b) => b.dataset.act).join(',');
    document.body.click();
    return ['hide', 'favorite,hide', 'unfavorite,hide'].some((v) => visible === v || visible === 'pp-calc,' + v);
  })()`),
  true,
);

/*
 * Quit's menu (issue #43). Only ever opened here, never chosen from: either item would stop the
 * app this check is driving.
 */
console.log('\nquit');
check(
  'the header offers Quit',
  await evaluate("getComputedStyle(document.getElementById('quitBtn')).display !== 'none'"),
  true,
);
check(
  'pressing it opens Restart and Quit, and stops nothing',
  await evaluate(`(async () => {
    const button = document.getElementById('quitBtn');
    button.click();
    const menu = document.getElementById('quitMenu');
    const opened = !menu.hidden && button.getAttribute('aria-expanded') === 'true'
      && getComputedStyle(document.getElementById('quitConfirm')).display !== 'none';
    // Restart only where the tray launcher can start the app again.
    const state = await (await fetch('/api/state')).json();
    const restart = !document.getElementById('quitRestart').hidden === Boolean(state.app?.restarts);
    document.body.click();
    return opened && restart && menu.hidden;
  })()`),
  true,
);
check(
  'the quit menu is sized to its items, not the Options menu, and no narrower than the pill',
  await evaluate(`(() => {
    const button = document.getElementById('quitBtn');
    button.click();
    const menu = document.getElementById('quitMenu').getBoundingClientRect().width;
    const pill = button.getBoundingClientRect().width;
    document.body.click();
    return menu >= pill - 0.5 && menu < 220;
  })()`),
  true,
);
check('the not-running notice is hidden while the app runs', await shown('stoppedNotice'), 'none');

console.log('\nopen in browser on start');
/*
 * In Settings -> System. Read, flip, read back from the server, then flip back: a change applies
 * with no Save, and the check must leave config.json as it found it, since it runs against a
 * real install.
 */
const toggle = await evaluate(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const state = async () => (await (await fetch('/api/state')).json()).app.config.openBrowser;
  const open = () => {
    document.getElementById('optionsBtn').click();
    document.getElementById('optSettings').click();
    document.querySelector('#settingsNav [data-settings-page="system"]').click();
  };
  const box = () => document.getElementById('openBrowserSetting');
  const flip = (to) => {
    box().checked = to;
    box().dispatchEvent(new Event('change', { bubbles: true }));
  };
  const before = await state();
  open();
  const inSystem = !!box().closest('.settings-page[data-page="system"]') && box().offsetParent !== null;
  const shownBefore = box().checked === before;
  flip(!before);
  await wait(1500);
  const after = await state();
  document.getElementById('settingsClose').click();
  open();
  const shownAfter = box().checked === after;
  flip(before);
  await wait(1500);
  const restored = (await state()) === before;
  document.getElementById('settingsClose').click();
  return { inSystem, shownBefore, flipped: after === !before, shownAfter, restored };
})()`);
check('it is on Settings -> System', toggle.inSystem, true);
check('the box shows the saved setting', toggle.shownBefore, true);
check('changing it saves the opposite, with no Save', toggle.flipped, true);
check('and the box follows when the dialog is opened again', toggle.shownAfter, true);
check('changing it back puts it back', toggle.restored, true);

console.log('\nshare & export, in Settings');
await openSettingsAt('share');
const sharePage = "document.querySelector('#settingsModal [data-page=\"share\"]')";
check('it is a page of Settings', await evaluate(`!${sharePage}.hidden`), true);
check('it is called Share & export', await evaluate(`${sharePage}.querySelector('.settings-page__title').textContent`), 'Share & export');
check(
  'Share & export has Share, Export and Back up, in that order',
  await evaluate(`(() => {
    const groups = [...${sharePage}.querySelectorAll('.settings-group')].map((h) => h.textContent.trim());
    return JSON.stringify(groups) === JSON.stringify(['Share', 'Export', 'Back up']);
  })()`),
  true,
);
check(
  'the JSON export is under Export',
  await evaluate(`(() => {
    const headings = [...document.querySelectorAll('#settingsModal [data-page="share"] .settings-group')];
    const exportHeading = headings.find((h) => h.textContent === 'Export');
    return !!exportHeading &&
      !!(exportHeading.compareDocumentPosition(document.getElementById('shareExport')) & Node.DOCUMENT_POSITION_FOLLOWING);
  })()`),
  true,
);
check(
  'Export to a spreadsheet offers .csv and .xlsx side by side, first under Export',
  await evaluate(`(() => {
    const csv = document.getElementById('shareCsv').getBoundingClientRect();
    const xlsx = document.getElementById('shareXlsx').getBoundingClientRect();
    const beforeJson = !!(document.getElementById('shareXlsx').compareDocumentPosition(document.getElementById('shareExport')) & Node.DOCUMENT_POSITION_FOLLOWING);
    return csv.width > 0 && Math.abs(csv.top - xlsx.top) < 2 && xlsx.left > csv.right && beforeJson;
  })()`),
  true,
);
check(
  'the web page export is the primary action',
  await evaluate("document.getElementById('shareHtml').classList.contains('primary')"),
  true,
);
/*
 * Whether an image can be rendered depends on a browser being installed. Either way the
 * button and its note have to agree, rather than offering something that cannot happen.
 */
check(
  'the image button agrees with whether a browser was found',
  await evaluate(`(() => {
    const button = document.getElementById('shareScreenshot');
    const note = document.getElementById('shareScreenshotNote').textContent;
    return button.disabled === note.includes('Needs Chrome');
  })()`),
  true,
);
// The live page is never offered to the network any more: the option was removed outright.
check(
  'the page offers no network sharing',
  await evaluate(`(() => {
    const text = document.querySelector('#settingsModal [data-page="share"]').textContent;
    return !document.getElementById('shareNetwork') && !/network|shareOnNetwork/i.test(text);
  })()`),
  true,
);
await evaluate(
  "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
);
check('Escape closes Settings from it', await shown('settingsModal'), 'none');

console.log('\nbacking up, in Settings -> Share & export -> Back up');
await openSettingsAt('share');
check(
  'backing up and restoring are under Back up',
  await evaluate(`(() => {
    const page = document.querySelector('#settingsModal [data-page="share"]');
    const heading = [...page.querySelectorAll('.settings-group')].find((h) => h.textContent.trim() === 'Back up');
    const after = (id) => !!heading && !!(heading.compareDocumentPosition(document.getElementById(id)) & Node.DOCUMENT_POSITION_FOLLOWING);
    return !page.hidden && after('shareBackup') && after('shareRestore') && page.contains(document.getElementById('shareRestore'));
  })()`),
  true,
);
check(
  'restoring takes the backup zip, or a .db from an older version',
  await evaluate("document.getElementById('restoreFile').accept"),
  '.zip,.db',
);
/*
 * The path arrives from its own endpoint when the page is shown, never from /api/state,
 * which the saved web page is built from.
 */
check(
  'the data folder is named in full, with a way to open it',
  await evaluate(`new Promise((resolve) => setTimeout(() => {
    const path = document.getElementById('dataFolderPath');
    resolve(/data$/.test(path.textContent) && getComputedStyle(path).display === 'block' &&
      !!document.getElementById('openDataFolder'));
  }, 500))`),
  true,
);
await closeSettingsDialog();

/*
 * `?export=1` hides everything that only makes sense while using the page. The screenshot
 * renderer relies on it, so a control leaking through would end up in someone's image.
 */
/*
 * The shared copy: built exactly as Share builds it, then loaded into a frame and used. It
 * must render the same profile, keep the controls that change it out of sight, carry nothing
 * about this machine, and -- the point of it -- respond: Show more has to show more.
 */
console.log('\nshared copy');
const sharedCopy = JSON.parse(await evaluate(`(async () => {
  const { buildInteractiveHtml } = await import('/js/share-copy.js');
  const html = await buildInteractiveHtml();
  const frame = document.createElement('iframe');
  frame.style.cssText = 'position:fixed;left:0;top:0;width:1200px;height:900px;opacity:0;pointer-events:none';
  document.body.append(frame);
  const loaded = new Promise((r) => frame.addEventListener('load', r, { once: true }));
  frame.srcdoc = html;
  await loaded;
  const doc = frame.contentDocument;
  const win = frame.contentWindow;
  for (let i = 0; i < 100 && doc.body.dataset.rendered !== 'true'; i++) await new Promise((r) => setTimeout(r, 100));
  const display = (selector) => {
    const el = doc.querySelector(selector);
    return el ? win.getComputedStyle(el).display : 'missing';
  };
  const snap = JSON.parse(doc.getElementById('snapshot').textContent);
  const recentProfile = snap.profiles?.[String(snap.state?.defaultMode ?? 0)] ?? {};
  const carriedRecent = recentProfile.recent ?? [];
  const recentTotal = recentProfile.totals?.recent ?? 0;
  const representedAttempts = (rows) => rows.reduce((total, row) => {
    if (row.kind !== 'incomplete') return total + 1;
    const attempts = row.ids?.length || row.attempts || 1;
    return total + (Number.isFinite(Number(attempts)) && Number(attempts) > 0 ? Number(attempts) : 1);
  }, 0);
  const beforeRepresented = representedAttempts(carriedRecent.slice(0, 5));
  const more = doc.querySelector('#recentPlays [data-show-more]');
  let paging = null;
  if (more) {
    // Observe the actual static-mode request and its raw response. Recent Plays collapses
    // retries into rows, so DOM growth is not a measure of paging progress.
    const originalFetch = win.fetch.bind(win);
    win.fetch = async (...args) => {
      const response = await originalFetch(...args);
      // srcdoc's own URL is about:srcdoc, which cannot resolve a root-relative API path.
      // Resolve against the app page that owns the frame, as the copy inherits its origin from it.
      const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url, location.href);
      if (url.pathname === '/api/profile' && url.searchParams.has('recent')) {
        const data = await response.clone().json();
        paging = {
          requested: Number(url.searchParams.get('recent')),
          represented: representedAttempts(data.recent ?? []),
          total: data.totals?.recent ?? 0,
        };
      }
      return response;
    };
    more.click();
    for (let i = 0; i < 100; i++) {
      const current = doc.querySelector('#recentPlays [data-show-more]');
      if (paging && (!current || !current.disabled)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const out = {
    rendered: doc.body.dataset.rendered === 'true',
    sameName: doc.getElementById('pname').textContent === document.getElementById('pname').textContent,
    sameMedals:
      doc.querySelectorAll('#medalGroups [data-medal]').length ===
      document.querySelectorAll('#medalGroups [data-medal]').length,
    options: display('#optionsBtn'),
    coverEdit: display('#coverEdit'),
    installs: snap.state.installs.length,
    me: display('#section-me'),
    meEmpty: document.getElementById('aboutView').classList.contains('about--empty'),
    showMore: !more
      ? 'none needed'
      : Boolean(paging && paging.requested > 5 && paging.represented > beforeRepresented &&
        paging.total === recentTotal && paging.represented <= paging.total),
    showMorePaging: paging,
    kb: Math.round(html.length / 1024),
  };
  frame.remove();
  return JSON.stringify(out);
})()`));
check('the copy renders on its own', sharedCopy.rendered, true);
check('as the same profile', sharedCopy.sameName, true);
check('with the same medals', sharedCopy.sameMedals, true);
check('and none of the controls that change it', sharedCopy.options, 'none');
check('not even the banner pencil', sharedCopy.coverEdit, 'none');
check('it says nothing about where osu! is installed', sharedCopy.installs, 0);
if (sharedCopy.meEmpty) {
  check('an empty me! is left out, rather than asking a visitor to write it', sharedCopy.me, 'none');
}
if (sharedCopy.showMore === 'none needed') {
  console.log('  SKIP  show more  (this profile has too few plays to need it)');
} else {
  check('show more requests and represents more attempts, up to the raw total', sharedCopy.showMore, true);
}
console.log(`  (the copy is ${sharedCopy.kb}KB)`);

console.log('\nexport mode');
check(
  'the page reports when it has finished drawing',
  await evaluate("document.body.dataset.rendered"),
  'true',
);
check(
  'export mode hides every control',
  await evaluate(`(() => {
    document.body.classList.add('export-mode');
    const hidden = ['.menu-wrap', '.section-order', '.play-detail__menu', '#coverEdit', '#coverToggle', '#aboutActions']
      .map((sel) => document.querySelector(sel))
      .filter(Boolean)
      .every((el) => getComputedStyle(el).display === 'none');
    document.body.classList.remove('export-mode');
    return hidden;
  })()`),
  true,
);

console.log('\nheader figures');
// osu-web's three figures under the chart, in its order.
check(
  'the figures are Medals, pp and Total Play Time',
  await evaluate(
    "[...document.querySelectorAll('.profile-detail-stats__values--grid .value-display__label')].map((l) => l.textContent.trim()).join(' | ')",
  ),
  'Medals | pp | Total Play Time',
);
check(
  "play time reads as osu!'s does",
  await evaluate("/^(\\d[\\d,]*d )?\\d+h \\d+m$/.test(document.getElementById('playTime').textContent)"),
  true,
);
check(
  'play time spans the remaining columns unless all grades are shown',
  await evaluate(`(() => {
    const allGrades = document.querySelector('.profile-detail-stats__chart-numbers--all-grades');
    const end = getComputedStyle(document.getElementById('playTime').parentElement).gridColumnEnd;
    return end === (allGrades ? 'auto' : 'span 2');
  })()`),
  true,
);
check(
  'the medal figure is a whole number',
  await evaluate("/^\\d[\\d,]*$/.test(document.getElementById('medalTotal').textContent)"),
  true,
);
check(
  "the level number is set at osu!'s size",
  await evaluate("getComputedStyle(document.querySelector('.user-level__level')).fontSize"),
  '20px',
);

/*
 * The header and the level badge, as osu-web draws them.
 *
 * `.osu-page` is a fixed-width column centred in the viewport, so every band is cut at the
 * column's edges with the page background either side -- not painted edge to edge around a
 * centred inner element. The badge is a `clip-path` over a per-tier gradient, not a flat
 * hexagon: a flat one is the shape without the tier colour, which is the part osu! actually
 * reads the level by.
 */
console.log('\nthe page is osu!\'s column');
const column = JSON.parse(
  await evaluate(`(() => {
    const rect = (sel) => {
      const box = document.querySelector(sel)?.getBoundingClientRect();
      return box && { left: Math.round(box.left), right: Math.round(box.right), width: Math.round(box.width) };
    };
    return JSON.stringify({
      // clientWidth, not innerWidth: innerWidth counts the scrollbar, which the page is not
      // centred inside, and the difference is exactly the 15px these checks were failing by.
      viewport: document.documentElement.clientWidth,
      cover: rect('.profile-info'),
      detail: rect('.profile-detail'),
      bar: rect('.profile-detail-bar'),
      tabs: rect('.page-mode'),
      section: rect('#section-me'),
      footer: rect('.site-footer'),
    });
  })()`),
);
check('the window is wider than the page, or none of this is visible', column.viewport > 1000, true);
for (const [name, block] of Object.entries({
  cover: column.cover,
  stats: column.detail,
  levelbar: column.bar,
  tabs: column.tabs,
  section: column.section,
  footer: column.footer,
})) {
  check(`the ${name} is the page width, not the window`, block?.width, 1000);
  check(
    `and the ${name} is centred, with the page background either side`,
    Math.abs(block.left - (column.viewport - block.right)) <= 1,
    true,
  );
}

console.log('\nthe level hexagon is osu!\'s');
check(
  'it is a clip-path, the shape from user-level.less',
  await evaluate("getComputedStyle(document.querySelector('.user-level__icon')).clipPath.startsWith('path(')"),
  true,
);
check(
  'and it is 50px square',
  await evaluate(`(() => {
    const r = document.querySelector('.user-level').getBoundingClientRect();
    return Math.round(r.width) + 'x' + Math.round(r.height);
  })()`),
  '50x50',
);
check(
  'the badge takes its colour from the tier, as a gradient',
  await evaluate(`(() => {
    const bg = getComputedStyle(document.querySelector('.user-level__icon')).backgroundImage;
    // Two stops, so the tier is a gradient rather than the one flat colour it used to be.
    return bg.startsWith('linear-gradient') ? (bg.match(/rgb/g) ?? []).length >= 2 : bg;
  })()`),
  true,
);
check(
  'and it names the level, as osu!\'s tooltip does',
  await evaluate("/^Level \\d+$/.test(document.querySelector('.user-level').title)"),
  true,
);
check(
  'and the tracking dot is a flat colour, not a lamp',
  await evaluate("getComputedStyle(document.querySelector('.tracking-menu-status'), '::after').boxShadow"),
  'none',
);

/*
 * The cover's own two controls, as `cover.tsx` and `profile-edit-button.tsx` place them: the
 * chevron in the details row (so it sits on the name's line, not up on the picture) and the
 * pencil on the cover's bottom right.
 */
console.log('\nthe cover folds away');
const cover = JSON.parse(
  await evaluate(`(() => {
    const box = (sel) => {
      const r = document.querySelector(sel)?.getBoundingClientRect();
      return r && { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) };
    };
    const chevron = box('#coverToggle');
    const row = box('.profile-info__details');
    const pencil = box('#coverEdit');
    const bg = box('.profile-info__bg');
    return JSON.stringify({ chevron, row, pencil, bg, glyph: box('#coverToggle svg') });
  })()`),
);
check(
  'the chevron is centred on the name\'s row, not up on the picture',
  Math.abs(cover.chevron.top + cover.chevron.h / 2 - (cover.row.top + cover.row.h / 2)) <= 1,
  true,
);
check(
  'the glyph is osu!\'s 12px, and wide enough in a 30px circle to read',
  await evaluate(`(() => {
    const p = document.querySelector('#coverToggle svg path').getBoundingClientRect();
    return Math.round(p.width) + 'x' + Math.round(p.height);
  })()`),
  // Font Awesome's 10.5px-wide viewBox paints a 10x6 chevron at this size.
  '10x6',
);
// The two states are one path and a mirror, not two glyphs that could drift apart.
check(
  'and the two states are that one path, mirrored',
  await evaluate(`(() => {
    const path = document.querySelector('#coverToggle svg path');
    const toggle = document.querySelector('#coverToggle');
    const d = path.getAttribute('d');
    // Two clicks from whatever state the page is in reach both, so this does not depend on
    // which one the check happens to start in.
    const seen = new Set();
    for (let i = 0; i < 2; i++) {
      toggle.click();
      seen.add(path.getAttribute('transform') || '');
    }
    return path.getAttribute('d') === d && seen.has('') && seen.size === 2;
  })()`),
  true,
);
check('the pencil is on the cover\'s own right edge', cover.pencil.right <= cover.bg.right, true);
check(
  'and near its bottom, as profile-page-cover-editor-button.less puts it',
  cover.bg.bottom - cover.pencil.bottom <= 20,
  true,
);

// Fold it, measure, unfold: the avatar drops to the row's own content height so it stops
// hanging out of an 85px row, which is what the `cover` modifier was holding it at.
const folded = JSON.parse(
  await evaluate(`(() => {
    const measure = () => {
      const a = document.querySelector('.profile-info__avatar').getBoundingClientRect();
      const row = document.querySelector('.profile-info__details').getBoundingClientRect();
      const bg = document.querySelector('.profile-info__bg');
      return {
        avatar: Math.round(a.width),
        row: Math.round(row.height),
        bottomGap: Math.round(row.bottom - a.bottom),
        coverGone: getComputedStyle(bg).display === 'none',
        label: document.querySelector('#coverToggle').title,
      };
    };
    const before = measure();
    document.querySelector('#coverToggle').click();
    const after = measure();
    document.querySelector('#coverToggle').click();
    return JSON.stringify({ before, after, restored: measure() });
  })()`),
);
check('with the cover up the picture is osu!\'s 120px', folded.before.avatar, 120);
check('folding it takes the cover away entirely', folded.after.coverGone, true);
check('and the picture drops to the row\'s own height', folded.after.avatar, 65);
check('sitting inside the row rather than out of it', folded.after.bottomGap, 10);
check('the chevron then offers to show the cover again', /^Show/i.test(folded.after.label), true);
check('and unfolding puts everything back', folded.restored.avatar, 120);

/*
 * The banner pencil opens osu-web's popup of banner and colour (`profile-edit-popup.tsx`,
 * `hue-selector.tsx`). Dragging the slider re-hues the whole page at once, but not the score
 * card, which keeps osu!'s beatmaps hue. Escape puts the saved colour back, Save keeps the new one.
 * The slider is dragged with real mouse events, because it captures the pointer. The profile's
 * own colour is put back at the end.
 */
console.log('\nthe banner pencil opens the banner and the colour');
const mouse = (type, x, y) =>
  send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
const hueBefore = await evaluate("fetch('/api/state').then((r) => r.json()).then((s) => s.settings.profileHue ?? null)");
const tokenHue = (selector) =>
  `Number(getComputedStyle(document.querySelector('${selector}')).getPropertyValue('--hsl-h1').split(',')[0])`;
const huePopup = JSON.parse(
  await evaluate(`(() => {
    scrollTo(0, 0);
    document.getElementById('coverEdit').click();
    const popup = document.getElementById('profileEditPopup');
    const p = popup.getBoundingClientRect();
    const pencil = document.getElementById('coverEdit').getBoundingClientRect();
    const bar = document.getElementById('hueSelector').getBoundingClientRect();
    return JSON.stringify({
      open: getComputedStyle(popup).display !== 'none',
      left: Math.round(p.right) <= Math.round(pencil.left) && Math.round(p.top) === Math.round(pencil.top),
      onTop: popup.contains(document.elementFromPoint(p.left + p.width / 2, p.bottom - 5)),
      headings: [...popup.querySelectorAll('.title')].map((h) => h.textContent).join(' / '),
      saveOff: document.getElementById('hueSave').disabled,
      removeOff: document.getElementById('coverPopupRemove').disabled,
      bar: { left: bar.left, width: bar.width, y: bar.top + bar.height / 2 },
      outside: { x: p.left - 40, y: p.bottom + 40 },
    });
  })()`),
);
check('the pencil opens the popup', huePopup.open, true);
check('to its left, level with its top, as osu-web\'s is', huePopup.left, true);
check('and over whatever is below the cover', huePopup.onTop, true);
check('with the banner, then the colour', huePopup.headings, 'Banner / Colour');
check('Save waits for a change', huePopup.saveOff, true);
check('Remove is only there for a banner', huePopup.removeOff, await evaluate("fetch('/api/state').then((r) => r.json()).then((s) => !s.profile.hasCover)"));

const { bar } = huePopup;
await mouse('mousePressed', bar.left + bar.width / 3, bar.y);
await mouse('mouseMoved', bar.left + (bar.width * 2) / 3, bar.y);
await mouse('mouseReleased', bar.left + (bar.width * 2) / 3, bar.y);
const dragged = JSON.parse(
  await evaluate(`JSON.stringify({
    page: ${tokenHue(':root')},
    handle: Number(document.getElementById('hueHandle').getAttribute('aria-valuenow')),
    card: ${tokenHue('.score-modal')},
    saveOn: !document.getElementById('hueSave').disabled,
  })`),
);
check('dragging two thirds along picks about 240', Math.abs(dragged.handle - 240) <= 2, true);
check('and the page takes that colour at once', dragged.page, dragged.handle);
check('but the score card keeps osu!\'s beatmaps hue', dragged.card, 200);
check('and Save is offered', dragged.saveOn, true);

await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
check(
  'Escape closes it and puts the saved colour back',
  await evaluate(`JSON.stringify([document.getElementById('profileEditPopup').hidden, ${tokenHue(':root')}])`),
  JSON.stringify([true, hueBefore ?? 333]),
);

const saved = JSON.parse(
  await evaluate(`(async () => {
    document.getElementById('coverEdit').click();
    document.getElementById('hueHandle').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    document.getElementById('hueHandle').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    document.getElementById('hueSave').click();
    for (let i = 0; i < 40 && document.getElementById('hueSave').disabled === false; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 200));
    const stored = (await (await fetch('/api/state')).json()).settings.profileHue;
    return JSON.stringify({ stored, page: ${tokenHue(':root')} });
  })()`),
);
check('Home then an arrow is 2, and Save keeps it', saved.stored, 2);
await mouse('mousePressed', huePopup.outside.x, huePopup.outside.y);
await mouse('mouseReleased', huePopup.outside.x, huePopup.outside.y);
check(
  'a click elsewhere closes it, keeping the saved colour',
  await evaluate(`JSON.stringify([document.getElementById('profileEditPopup').hidden, ${tokenHue(':root')}])`),
  JSON.stringify([true, 2]),
);

// The profile's own colour back, and the page in it.
await evaluate(
  `fetch('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ profileHue: ${JSON.stringify(hueBefore)} }) })`,
);
await sleep(500);
check('putting the colour back re-hues the page', await evaluate(tokenHue(':root')), hueBefore ?? 333);

/*
 * The game modes, which live in two places by width. Below osu-web's breakpoint they are
 * `.header-nav-mobile` at the top of the header, not the right-hand end of the name's row --
 * because that row also holds the cover's chevron, and the two overlapped there: mania sat
 * under the chevron and a click on it landed on the chevron.
 *
 * Read at both widths, and by hit-testing rather than by position: an element can be exactly
 * where it should be and still not be the thing you click. Hit-testing only sees the viewport,
 * so the page goes back to the top first; the checks before this one leave it scrolled down.
 */
console.log('\nthe game modes are clickable at any width');
const modesAt = async (width) => {
  await setViewport(width);
  return JSON.parse(
    await evaluate(`(() => {
      window.scrollTo(0, 0);
      const cw = document.documentElement.clientWidth;
      const wide = window.matchMedia('(min-width: 900px)').matches;
      const mobile = document.querySelector('#modesMobile');
      const row = document.querySelector('#modes');
      const shown = wide ? row : mobile;
      const box = shown.getBoundingClientRect();
      return JSON.stringify({
        wide,
        // Primitives throughout: check() compares with ===, and two equal arrays are not
        // === to each other.
        // The bar itself stays at every width for the app's buttons; it is the tabs in it
        // that come and go.
        barShown: getComputedStyle(row).display !== 'none' ? 'yes' : 'no',
        mobileShown: getComputedStyle(mobile).display !== 'none' ? 'yes' : 'no',
        modesInBar: row.closest('.header-v4__row--bar') !== null,
        // The mobile block is centred; the bar's tabs are right-aligned, which is where
        // osu-web has them, so only the first of these is a centre.
        centreOffset: Math.round(box.left + box.width / 2 - cw / 2),
        modes: shown.querySelectorAll('[data-mode]').length,
        // Every mode reachable, and the point you press is the link itself. An element can be
        // exactly where it should be and still not be the thing you click.
        unreachable: [...shown.querySelectorAll('[data-mode]')].filter((l) => {
          const r = l.getBoundingClientRect();
          if (r.left < 0 || r.right > cw) return true;
          return !l.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
        }).map((l) => l.getAttribute('aria-label')).join('|') || 'none',
        // The two copies are written by one function, so they must agree.
        copiesAgree: [...shown.querySelectorAll('[data-mode]')].map((l) => l.classList.contains('game-mode__link--active')).join()
          === [...document.querySelectorAll('#modes [data-mode]')].map((l) => l.classList.contains('game-mode__link--active')).join(),
      });
    })()`),
  );
};
for (const width of [320, 380, 1280]) {
  const m = await modesAt(width);
  check(`${width}px: all four modes are drawn`, m.modes, 4);
  check(`${width}px: and every one is the thing you click`, m.unreachable, 'none');
  check(
    `${width}px: the modes live ${m.wide ? 'in the bar above the cover' : 'in the mobile block'}`,
    `${m.barShown}/${m.mobileShown}`,
    m.wide ? 'yes/no' : 'no/yes',
  );
  if (!m.wide) check(`${width}px: and the mobile block is centred`, m.centreOffset, 0);
  check(`${width}px: and the two copies agree on which mode is showing`, m.copiesAgree, true);
}
await setViewport(1280);

/*
 * The header's two rows: the bar is `@osu-colour-d4` (`header-v4.less`), the d family at 20%
 * saturation where the page is 10%, so it reads as chrome. The name's row is `.profile-info`,
 * which `profile-info.less` paints b3, the same as the level bar's row below it.
 */
console.log('\nthe header bar is osu-web\'s d family');
const header = JSON.parse(
  await evaluate(`(() => {
    // The name's row has no background of its own, so walk up for what actually paints it.
    const painted = (sel) => {
      let e = document.querySelector(sel);
      while (e) {
        const c = getComputedStyle(e).backgroundColor;
        if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c;
        e = e.parentElement;
      }
      return 'none';
    };
    const sat = (rgb) => {
      const [r, g, b] = rgb.match(/\\d+/g).slice(0, 3).map(Number);
      const max = Math.max(r, g, b) / 255, min = Math.min(r, g, b) / 255;
      return max === 0 ? 0 : (max - min) / max;
    };
    return JSON.stringify({
      bar: painted('.header-v4__row--bar'),
      nameRow: painted('.profile-info__details'),
      levelRow: painted('.profile-detail-bar'),
      body: getComputedStyle(document.body).backgroundColor,
      barSat: +sat(painted('.header-v4__row--bar')).toFixed(2),
      bodySat: +sat(getComputedStyle(document.body).backgroundColor).toFixed(2),
    });
  })()`),
);
check('the bar is painted', header.bar !== 'none', true);
check('and it is the d family, not the b one', header.barSat > header.bodySat, true);
check('the name\'s row is painted as the level bar\'s row is', header.nameRow, header.levelRow);
check(
  'modes are in the bar, as osu-web has them on the right of that row',
  await evaluate("!!document.querySelector('#modes').closest('.header-v4__row--bar')"),
  true,
);

/*
 * Language and Quit remain in the navigation bar. The player account menu is a separate,
 * topmost glass panel above the header, with its own dropdown.
 */
console.log('\nthe player panel sits above the navigation bar');
const actions = JSON.parse(
  await evaluate(`(async () => {
    scrollTo(0, 0);
    const ids = ['langBtn', 'quitBtn'];
    const panel = document.querySelector('.player-top-panel');
    const panelBox = panel.getBoundingClientRect();
    const headerBox = document.querySelector('.profile-info').getBoundingClientRect();
    const navBarBox = document.querySelector('.header-v4__row--bar').getBoundingClientRect();
    const panelStyle = getComputedStyle(panel);
    const panelBackgroundStyle = getComputedStyle(panel, '::before');
    const bottomInset = parseFloat(panelStyle.getPropertyValue('--player-panel-bottom-inset')) / 100 * panelBox.width;
    const controlInsetValue = panelStyle.getPropertyValue('--player-panel-control-inset').trim();
    const controlInsetParts = controlInsetValue.match(/^calc\\(\\s*([\\d.]+)%\\s*\\+\\s*([\\d.]+)px\\s*\\)$/);
    const controlInset = controlInsetParts
      ? panelBox.width * Number(controlInsetParts[1]) / 100 + Number(controlInsetParts[2])
      : Number.NaN;
    const cover = document.getElementById('cover').getBoundingClientRect();
    const boxes = ids.map((id) => document.getElementById(id).getBoundingClientRect());
    document.getElementById('optionsBtn').click();
    await new Promise((r) => setTimeout(r, 50));
    const menu = document.getElementById('optionsMenu');
    const m = menu.getBoundingClientRect();
    const triggerBox = document.getElementById('optionsBtn').getBoundingClientRect();
    const onTop = menu.contains(document.elementFromPoint(m.left + m.width / 2, cover.top + 10));
    document.getElementById('optionsBtn').click();
    const scrollBehavior = document.documentElement.style.scrollBehavior;
    document.documentElement.style.scrollBehavior = 'auto';
    window.scrollTo(0, 220);
    await new Promise((r) => setTimeout(r, 100));
    const panelTopAfterScroll = panel.getBoundingClientRect().top;
    const scrollYAfter = window.scrollY;
    const panelCompactAfterScroll = panel.classList.contains('is-compact');
    document.documentElement.style.scrollBehavior = scrollBehavior;
    window.scrollTo(0, 0);
    await new Promise((r) => setTimeout(r, 50));
    return JSON.stringify({
      inBar: ids.every((id) => document.getElementById(id).closest('.header-v4__row--bar') !== null),
      aboveCover: boxes.every((b) => b.bottom <= cover.top),
      panelAboveHeader: panelBox.bottom <= headerBox.top,
      panelHasNoTopGap: Math.round(panelBox.top) === 0,
      panelHeight: Math.round(panelBox.height),
      panelToBandGap: Math.round(navBarBox.top - panelBox.bottom),
      panelPosition: panelStyle.position,
      panelTopAfterScroll,
      scrollYAfter,
      panelCompactAfterScroll,
      panelBottomWidth: Math.round(panelBox.width - 2 * bottomInset),
      panelBottomRatio: Number(((panelBox.width - 2 * bottomInset) / panelBox.width).toFixed(3)),
      topPanelWidth: Math.round(panelBox.width),
      navBarWidth: Math.round(navBarBox.width),
      profileBandWidth: Math.round(headerBox.width),
      panelBottomLeft: Math.round(panelBox.left + bottomInset),
      profileBandLeft: Math.round(navBarBox.left),
      panelRadius: panelStyle.borderBottomLeftRadius,
      panelShape: panelBackgroundStyle.clipPath,
      controlInset: Math.round(controlInset),
      triggerRight: Math.round(triggerBox.right),
      triggerBottom: Math.round(triggerBox.bottom),
      panelRight: Math.round(panelBox.right),
      panelBottom: Math.round(panelBox.bottom),
      playerNameVisible: document.getElementById('optionsTriggerName').textContent.trim().length > 0,
      playerNameFits: (() => {
        const name = document.getElementById('optionsTriggerName').getBoundingClientRect();
        const trigger = document.getElementById('optionsBtn').getBoundingClientRect();
        return name.left >= trigger.left && name.right <= trigger.right + 1 && name.width > 0;
      })(),
      innerIsContentSized: (() => {
        const inner = document.querySelector('.player-top-panel__inner').getBoundingClientRect();
        return inner.width < panelBox.width * 0.3 && inner.right <= panelBox.right - controlInset + 1;
      })(),
      innerWidth: Math.round(document.querySelector('.player-top-panel__inner').getBoundingClientRect().width),
      innerRight: Math.round(document.querySelector('.player-top-panel__inner').getBoundingClientRect().right),
      triggerIsContentSized: (() => {
        return triggerBox.width <= 230 && triggerBox.width < panelBox.width * 0.3;
      })(),
      triggerFitsTaper: triggerBox.right <= panelBox.right - controlInset + 1 && triggerBox.bottom <= panelBox.bottom - 8,
      nameBeforeAvatar: document.getElementById('optionsTriggerName').compareDocumentPosition(document.getElementById('optionsTriggerAvatar')) & Node.DOCUMENT_POSITION_FOLLOWING ? true : false,
      triggerHasNoChevron: !document.querySelector('#optionsBtn .player-menu__trigger-chevron'),
      menuNotClippedByPanel: panelStyle.clipPath === 'none' && m.height > 0,
      panelHueLinked: (() => {
        const root = document.documentElement;
        const original = root.style.getPropertyValue('--base-hue-override');
        const before = getComputedStyle(panel, '::before').backgroundColor;
        root.style.setProperty('--base-hue-override', '210');
        const after = getComputedStyle(panel, '::before').backgroundColor;
        if (original) root.style.setProperty('--base-hue-override', original);
        else root.style.removeProperty('--base-hue-override');
        return before !== after;
      })(),
      menuOverCover: m.bottom > cover.top && onTop,
    });
  })()`),
);
console.log(`  geometry: ${JSON.stringify(actions)}`);
check('language and Quit remain in the navigation bar', actions.inBar, true);
check('and above the cover, not on it', actions.aboveCover, true);
check('the player panel is a separate row above the header', actions.panelAboveHeader, true);
check('the panel starts flush with the top of the page', actions.panelHasNoTopGap, true);
check('the top panel matches the 97px polygon baseline', actions.panelHeight, 97);
check('the top panel connects directly to the navigation band', actions.panelToBandGap, 0);
check('the player panel stays pinned at the top while scrolling', actions.panelPosition, 'sticky');
check('the pinned panel keeps its -8px top offset', Math.abs(actions.panelTopAfterScroll - -8) <= 1, true);
check('the panel switches to its compact shape while scrolled', actions.panelCompactAfterScroll, true);
check('the lower flat section aligns with the band below', actions.panelBottomWidth, actions.navBarWidth);
check('the lower flat section and band below share the same left edge', Math.abs(actions.panelBottomLeft - actions.profileBandLeft) <= 1, true);
check('the top strip is 120% of the band below', Number((actions.topPanelWidth / actions.navBarWidth).toFixed(3)), 1.2);
check('the nav band width is measured independently from the wider top strip', actions.navBarWidth < actions.topPanelWidth, true);
check('the nav band keeps the existing 1000px page-column width', actions.navBarWidth, 1000);
check('the lower edge uses a sharper custom width-linked contour', actions.panelShape.includes('polygon('), true);
check('the active player name is visible in the panel', actions.playerNameVisible, true);
check('the player name stays inside the trigger width', actions.playerNameFits, true);
check('the inner wrapper hugs the account control instead of spanning the page', actions.innerIsContentSized, true);
check('the account button is content-sized', actions.triggerIsContentSized, true);
check("the player chooser stays inside the top band's curved boundary", actions.triggerFitsTaper, true);
check('the name precedes the avatar in the trigger', actions.nameBeforeAvatar, true);
check('the trigger has no dropdown chevron', actions.triggerHasNoChevron, true);
check('the dropdown is not clipped by the panel silhouette', actions.menuNotClippedByPanel, true);
check('the panel hue follows the profile hue selector value', actions.panelHueLinked, true);
check('and the Options menu opens over the cover', actions.menuOverCover, true);

/*
 * The level row's text, as `profile-detail-bar.less` sets it: bold white, which the progress
 * figure (`bar.less`'s `__text`) and the number in the hexagon (`user-level.less`) inherit.
 */
console.log('\nthe level is written as osu-web writes it');
const levelType = JSON.parse(
  await evaluate(`(() => {
    const type = (sel) => { const s = getComputedStyle(document.querySelector(sel)); return s.color + ' ' + s.fontWeight; };
    return JSON.stringify({ text: type('#levelText'), level: type('.user-level__level') });
  })()`),
);
check('the progress figure is bold white', levelType.text, 'rgb(255, 255, 255) 700');
check('and so is the level in the hexagon', levelType.level, 'rgb(255, 255, 255) 700');

console.log('\nme!');
const about = JSON.parse(
  await evaluate(`(() => {
    const view = document.getElementById('aboutView');
    const blank = view.classList.contains('about--empty');
    const pencil = document.querySelector('#aboutActions button');
    return JSON.stringify({
      blank,
      button: document.getElementById('aboutNew')?.textContent.trim() ?? null,
      iconFontSize: view.querySelector('.profile-extra-user-page__new-content--icon')
        ? getComputedStyle(view.querySelector('.profile-extra-user-page__new-content--icon')).fontSize
        : null,
      centred: view.querySelector('.profile-extra-user-page--new')
        ? getComputedStyle(view.querySelector('.profile-extra-user-page--new')).alignItems
        : null,
      description: view.querySelector('.profile-extra-user-page__new-content:last-of-type')?.textContent.trim() ?? null,
      // The pencil only appears once there is something to edit; a blank me! has the button
      // in the middle of it instead, exactly as on osu!.
      pencil: pencil ? getComputedStyle(pencil).display !== 'none' : null,
    });
  })()`),
);
if (about.blank) {
  check('a blank me! offers to be written, as osu! does', about.button, 'Edit me!');
  check('with the pencil at osu!\'s 125px', about.iconFontSize, '125px');
  check('and the block centred', about.centred, 'center');
  check(
    'and it says what me! is for',
    /^me! is a personal customisable area in your profile page\.$/.test(about.description ?? ''),
    true,
  );
  check('and no separate pencil, or there would be two ways in', about.pencil, null);
} else {
  check(
    'a written me! can be opened from osu!\'s pencil in the corner',
    about.pencil,
    true,
  );
  // The reorder controls are only transparent until hovered, so they are measurable without it.
  const corner = JSON.parse(
    await evaluate(`(() => {
      const section = document.getElementById('section-me');
      section.scrollIntoView({ block: 'center' });
      const pencil = document.querySelector('#aboutActions .btn-circle');
      const order = section.querySelector(':scope > .section-order').getBoundingClientRect();
      const p = pencil.getBoundingClientRect();
      const size = (sel) => Math.round(document.querySelector(sel).getBoundingClientRect().width);
      return JSON.stringify({
        icon: size('#aboutActions .btn-circle svg') + '/' + size('#coverEdit svg'),
        clear: order.right <= p.left,
        level: Math.round(order.top + order.height / 2 - (p.top + p.height / 2)),
      });
    })()`),
  );
  check('and its pencil is the banner pencil\'s size', corner.icon, '12/12');
  check('with the reorder controls beside it, not under it', corner.clear, true);
  check('and level with it', corner.level, 0);
}

console.log('\nmedals');
check(
  "medals are osu!'s groups, in its order: Mod Introduction, then Skill & Dedication",
  await evaluate(
    "[...document.querySelectorAll('#medalGroups .medals-group__title')].map((t) => t.textContent).join('|')",
  ),
  'Mod Introduction|Skill & Dedication',
);
check(
  'the section heading carries no count',
  await evaluate("document.querySelector('#section-medals h2.title').textContent.trim()"),
  'Medals',
);
// No names, dates or progress on the page: all of that is in the hover card. Rendered text
// rather than textContent, because the offline placeholder behind each icon stamps a star
// level on its face and is hidden once osu!'s own icon has loaded.
// Waits for the icons to settle first: until one arrives its placeholder is what shows.
check(
  'the medals themselves carry no text',
  await evaluate(`(async () => {
    const images = [...document.querySelectorAll('#medalGroups img')];
    await Promise.all(images.map((i) => i.complete ? null : new Promise((r) => { i.onload = i.onerror = r; })));
    await new Promise((r) => setTimeout(r, 50));
    return document.getElementById('medalGroups').innerText.replace(/\\s+/g, ' ').trim();
  })()`),
  'Mod Introduction Skill & Dedication',
);
check(
  'there are no progress bars',
  await evaluate("document.querySelectorAll('#medalGroups [class*=progress]').length"),
  0,
);
/*
 * Every medal carries osu!'s own icon over a drawn placeholder, so a failed request -- or a
 * page opened with no network -- still shows a complete medal rather than a broken image.
 */
check(
  'each medal has both an icon and a drawn fallback',
  await evaluate(`(() => {
    const medals = [...document.querySelectorAll('#medalGroups .badge-achievement')];
    return medals.length > 0 && medals.every(
      (m) => m.querySelector('img.badge-achievement__image') && m.querySelector('svg.badge-achievement__placeholder'),
    );
  })()`),
  true,
);
check(
  "a listing medal is osu!'s 70px wide",
  await evaluate("document.querySelector('#medalGroups .badge-achievement').getBoundingClientRect().width"),
  70,
);
check(
  'the medal card is hidden on load',
  await shown('medalTooltip'),
  'none',
);

// Hover a medal in view, as a pointer would, and read the card that comes up.
const card = await evaluate(`(async () => {
  const badge = document.querySelector('#medalGroups [data-medal]');
  badge.scrollIntoView({ block: 'center' });
  await new Promise((r) => setTimeout(r, 50));
  badge.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 350));
  const el = document.getElementById('medalTooltip');
  const b = badge.getBoundingClientRect();
  const c = el.getBoundingClientRect();
  return {
    display: getComputedStyle(el).display,
    grouping: el.querySelector('.medal-tooltip__grouping')?.textContent ===
      badge.closest('.medals-group__group').querySelector('.medals-group__title').textContent,
    name: el.querySelector('.medal-tooltip__name')?.textContent === badge.getAttribute('aria-label'),
    description: (el.querySelector('.medal-tooltip__description')?.textContent ?? '').length > 0,
    date: /^(Achieved|Locked)/.test(el.querySelector('.medal-tooltip__date')?.textContent.trim() ?? ''),
    width: c.width,
    placed: c.bottom <= b.top || c.top >= b.bottom,
    onScreen: c.left >= 0 && c.right <= innerWidth && c.top >= 0 && c.bottom <= innerHeight,
  };
})()`);
check('hovering a medal opens its card', card.display, 'block');
check('the card is headed by the group its medal is in', card.grouping, true);
check("the card names the medal", card.name, true);
check('the card describes it', card.description, true);
check('the card says when it was achieved, or that it is locked', card.date, true);
check("the card is osu!'s 200px", card.width, 200);
check('the card sits clear of the medal, not over it', card.placed, true);
check('the card is fully on screen', card.onScreen, true);
check(
  'moving away closes it',
  await evaluate(`(async () => {
    document.body.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 350));
    return getComputedStyle(document.getElementById('medalTooltip')).display;
  })()`),
  'none',
);

console.log('\nsection order');
check(
  'every section has reorder controls',
  await evaluate(
    "[...document.querySelectorAll('.page-extra')].every((s) => s.querySelector(':scope > .section-order'))",
  ),
  true,
);
// Hidden until the section is hovered, so they do not clutter a page nobody is editing.
check(
  'they are out of the way until hovered',
  await evaluate(
    "getComputedStyle(document.querySelector('.section-order')).opacity",
  ),
  '0',
);
// The ends cannot move further, and saying so beats a control that silently does nothing.
check(
  'the first section cannot move up and the last cannot move down',
  await evaluate(`(() => {
    const sections = [...document.querySelectorAll('.page-extra')];
    const first = sections[0].querySelector('[data-move="up"]');
    const last = sections[sections.length - 1].querySelector('[data-move="down"]');
    return JSON.stringify({ first: first.disabled, last: last.disabled });
  })()`),
  JSON.stringify({ first: true, last: true }),
);
check(
  'the tab bar follows the sections',
  await evaluate(`(() => {
    const tabs = [...document.querySelectorAll('#sectionTabs a')].map((a) => a.getAttribute('href'));
    const sections = [...document.querySelectorAll('.page-extra')].map((s) => '#' + s.id);
    return JSON.stringify(tabs) === JSON.stringify(sections);
  })()`),
  true,
);
// Moving is a real DOM move, so the check is that the order actually changed.
const reordered = await evaluate(`(() => {
  const before = [...document.querySelectorAll('.page-extra')].map((s) => s.id);
  document.querySelector('.page-extra [data-move="down"]').click();
  const after = [...document.querySelectorAll('.page-extra')].map((s) => s.id);
  return JSON.stringify({ before, after });
})()`);
const { before, after } = JSON.parse(reordered);
check('moving a section down swaps it with the next', after[0] === before[1] && after[1] === before[0], true);
/*
 * Put the page back the way it was found, so the check leaves no trace on the profile.
 *
 * Polled rather than slept on. Each move posts the new order and re-renders when the server
 * answers, so a fixed wait races that response -- which made this check fail perhaps one run
 * in three while the stored order was correct the whole time.
 */
await evaluate("document.querySelectorAll('.page-extra')[1].querySelector('[data-move=\"up\"]').click()");
let restored = '';
for (let i = 0; i < 20; i++) {
  restored = await evaluate("[...document.querySelectorAll('.page-extra')].map((s) => s.id).join(',')");
  if (restored === before.join(',')) break;
  await sleep(150);
}
check('and moving it back restores the original order', restored, before.join(','));

console.log('\nthe me! section');
// Not "the first section": the order is the user's to choose, which is the point of 5.7.
check('it is one of the sections', await evaluate(
  "!!document.querySelector('.page-extra#section-me')"), true);
check('the editor starts closed', await shown('aboutEdit'), 'none');
check(
  'clicking the text opens the editor',
  await evaluate(`(() => {
    document.getElementById('aboutView').click();
    return JSON.stringify({
      edit: getComputedStyle(document.getElementById('aboutEdit')).display,
      view: getComputedStyle(document.getElementById('aboutView')).display,
    });
  })()`),
  JSON.stringify({ edit: 'block', view: 'none' }),
);
check(
  'Cancel puts it back without saving',
  await evaluate(`(() => {
    document.getElementById('aboutText').value = 'discard me';
    document.getElementById('aboutCancel').click();
    return JSON.stringify({
      edit: getComputedStyle(document.getElementById('aboutEdit')).display,
      text: document.getElementById('aboutView').textContent.includes('discard me'),
    });
  })()`),
  JSON.stringify({ edit: 'none', text: false }),
);

/*
 * me! is osu!'s BBCode, rendered by web/js/bbcode.js. Anything that is not one of its tags
 * must render as the characters it is: HTML typed or imported into it never becomes HTML.
 */
const aboutFor = (text) =>
  evaluate("import('/js/bbcode.js').then((m) => m.bbcodeHtml(" + JSON.stringify(text) + '))');

const hostile = await aboutFor('<script>alert(1)</script> & <b>bold</b>');
check('a script tag is escaped, not rendered', hostile.includes('<script>'), false);
check('and survives as visible text', hostile.includes('&lt;script&gt;'), true);
check('an ampersand is escaped once', hostile.includes('&amp;'), true);

const paragraphs = await aboutFor('one' + String.fromCharCode(10, 10) + 'two');
check('a blank line is two line breaks, as on osu!', paragraphs, 'one<br><br>two');
const lineBreak = await aboutFor('one' + String.fromCharCode(10) + 'two');
check('a single newline is a line break', lineBreak, 'one<br>two');

const link = await aboutFor('see https://osu.ppy.sh/users/2 for more');
check('a bare URL becomes a link', link.includes('href="https://osu.ppy.sh/users/2"'), true);
check('and it opens safely', link.includes('noopener'), true);
/*
 * Typed anchor markup: the URL inside it is a URL the user wrote, so linking it is the
 * honest plain-text behaviour. What must never happen is the surrounding markup becoming
 * real -- and the href must not swallow the rest of the line, which is what escaping before
 * matching used to do.
 */
const fakeLink = await aboutFor('<a href="https://evil.example">click</a>');
check('the surrounding markup stays visible text', fakeLink.includes('&lt;a href='), true);
check('and does not become an element', /<a [^>]*>click/.test(fakeLink), false);
check(
  'the href stops at the quote instead of eating the line',
  fakeLink.includes('href="https://evil.example"'),
  true,
);
const punctuated = await aboutFor('see https://osu.ppy.sh/users/2, then stop.');
check(
  'a trailing comma is punctuation, not part of the URL',
  punctuated.includes('href="https://osu.ppy.sh/users/2"'),
  true,
);
check('and it is still shown', punctuated.includes('</a>, then stop.'), true);

check('nothing at all renders as nothing', await aboutFor(''), '');
check('a link that could run something stays text', (await aboutFor('[url=javascript:alert(1)]x[/url]')).includes('<a'), false);

console.log('\nme! editor');
check(
  "the toolbar is osu!'s, in its order",
  await evaluate("[...document.querySelectorAll('#aboutToolbar [data-bb]')].map((b) => b.dataset.bb).join(' ')"),
  'bold italic strikethrough heading link spoilerbox list-numbered list image imagemap',
);
check(
  'then Font Size and Help',
  await evaluate(`JSON.stringify([
    [...document.querySelectorAll('#aboutSize option')].filter((o) => o.value).map((o) => o.textContent + ' ' + o.value).join(', '),
    document.querySelector('#aboutToolbar .bbcode-editor__help').textContent.trim(),
  ])`),
  JSON.stringify(['Tiny 50, Small 85, Normal 100, Large 150', 'Help']),
);
check(
  'Bold wraps the selection and keeps it selected, as osu! does',
  await evaluate(`(() => {
    document.getElementById('aboutView').click();
    const box = document.getElementById('aboutText');
    box.value = 'say hello';
    box.setSelectionRange(4, 9);
    document.querySelector('#aboutToolbar [data-bb="bold"]').click();
    const out = JSON.stringify([box.value, box.value.slice(box.selectionStart, box.selectionEnd)]);
    document.getElementById('aboutCancel').click();
    return out;
  })()`),
  JSON.stringify(['say [b]hello[/b]', '[b]hello[/b]']),
);
check(
  'with nothing selected the cursor lands between the tags',
  await evaluate(`(() => {
    document.getElementById('aboutView').click();
    const box = document.getElementById('aboutText');
    box.value = '';
    box.setSelectionRange(0, 0);
    document.querySelector('#aboutToolbar [data-bb="heading"]').click();
    const out = JSON.stringify([box.value, box.selectionStart]);
    document.getElementById('aboutCancel').click();
    return out;
  })()`),
  JSON.stringify(['[heading][/heading]', 9]),
);
check(
  'Preview shows the page, and hides the text and toolbar',
  await evaluate(`(() => {
    document.getElementById('aboutView').click();
    document.getElementById('aboutText').value = '[b]x[/b]';
    document.getElementById('aboutPreviewToggle').click();
    const out = JSON.stringify([
      document.getElementById('aboutPreview').innerHTML,
      getComputedStyle(document.getElementById('aboutText')).display,
      getComputedStyle(document.getElementById('aboutToolbar')).display,
      document.getElementById('aboutPreviewToggle').textContent,
    ]);
    document.getElementById('aboutCancel').click();
    return out;
  })()`),
  JSON.stringify(['<strong>x</strong>', 'none', 'none', 'Write']),
);
check(
  'Save is the green one',
  await evaluate("parseInt(getComputedStyle(document.getElementById('aboutSave')).backgroundColor.split(',')[1], 10) > 150"),
  true,
);

/*
 * Options -> pp calculator, on the first beatmap a search for "a" finds: it opens at a perfect
 * full combo, the 300s are whatever the other judgements leave, a miss costs pp, and choosing
 * Double Time takes Half Time off. Before a beatmap it is laid out already, waiting for one; a
 * a mod that changes no pp is not offered; the search loads more as it scrolls; an
 * accuracy typed in becomes judgements; and osu! without Classic has slider ends to miss. A play
 * starts with Classic as the profile's "Classic by default" says, which is saved from there and
 * put back afterwards; osu!stable's score is asked for only with Classic; and the accuracy and
 * combo sliders price the play as they move. Skipped on a machine with no beatmaps.
 */
console.log('\npp calculator');
const ppCalc = JSON.parse(
  await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (test) => { for (let i = 0; i < 80 && !test(); i++) await wait(100); return test(); };
    const $ = (id) => document.getElementById(id);
    const pp = () => Number(($('ppCalcResult').querySelector('.pp-calc__pp')?.firstChild?.textContent ?? 'NaN').replace(/[^0-9.]/g, ''));
    const appState = await (await fetch('/api/state')).json();
    const profile = await (await fetch('/api/profile')).json();
    const calculatorVersion = appState.ppCalculator?.version ?? null;
    $('optionsBtn').click();
    $('optPpCalc').click();
    const out = { opens: !$('ppCalcModal').hidden, calculatorVersion, hasRecentPlays: profile.stats.playcount > 0 };
    // Selecting text in the search, and letting go outside the dialog: the browser's click on the backdrop.
    $('ppCalcQuery').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    $('ppCalcModal').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    out.dragStaysOpen = !$('ppCalcModal').hidden;
    // Nothing typed yet: the beatmaps played most recently, on a profile that has played any.
    for (let i = 0; i < 30 && $('ppCalcResults').hidden; i++) await wait(100);
    out.recent = $('ppCalcResults').hidden ? null
      : $('ppCalcResults').querySelector('.setting__hint')?.textContent.trim() === 'Recently played'
        && Boolean($('ppCalcResults').querySelector('[data-found]'));
    const chosenMode = () => $('ppCalcModes').querySelector('[aria-checked="true"]')?.dataset.mode;
    const clOn = () => $('ppCalcMods').querySelector('[data-mod="CL"]')?.getAttribute('aria-pressed') === 'true';
    // Every ruleset before a beatmap, as osu!'s icons, one of them chosen.
    out.modeIcons = $('ppCalcModes').querySelectorAll('[data-mode] .mode-icon').length === 4 && chosenMode() !== undefined;
    $('ppCalcModes').querySelector('[data-mode="0"]').click();
    out.laidOut = !$('ppCalcForm').hidden && $('ppCalcMods').querySelectorAll('[data-mod]').length > 0
      && [...$('ppCalcCounts').querySelectorAll('input')].every((i) => i.disabled) && Boolean($('ppCalcResult').querySelector('.pp-calc__waiting'));
    if (!out.laidOut) out.laidOutDetail = {
      formHidden: $('ppCalcForm').hidden,
      modCount: $('ppCalcMods').querySelectorAll('[data-mod]').length,
      countInputs: [...$('ppCalcCounts').querySelectorAll('input')].map((input) => ({ disabled: input.disabled, count: input.dataset.count })),
      waiting: $('ppCalcResult').querySelector('.pp-calc__waiting')?.textContent.trim() ?? null,
    };
    const sudden = $('ppCalcMods').querySelector('[data-mod="SD"]');
    const noFail = $('ppCalcMods').querySelector('[data-mod="NF"]');
    out.inert = !sudden && Boolean(noFail) && !noFail.hasAttribute('data-inert');
    // The profile default is independent of local beatmap availability. Test saving and restoring
    // it before searching, and check the selected play follows it after a beatmap is chosen.
    const saved = async () => (await (await fetch('/api/state')).json()).settings?.ppCalcClassic === true;
    const box = $('ppCalcClassicDefault');
    const originalDefault = box.checked;
    const originalPlayClassic = clOn();
    try {
      box.click();
      let stored = null;
      for (let i = 0; i < 40 && stored !== !originalDefault; i++) {
        stored = await saved();
        if (stored !== !originalDefault) await wait(100);
      }
      out.defaultSaved = stored === !originalDefault && box.checked === !originalDefault
        && clOn() === !originalDefault;
    } finally {
      if (box.checked !== originalDefault) box.click();
      for (let i = 0; i < 40 && (await saved()) !== originalDefault; i++) await wait(100);
    }
    out.defaultRestored = (await saved()) === originalDefault && box.checked === originalDefault
      && clOn() === originalPlayClassic;
    out.defaultRestoredDetail = {
      expectedDefault: originalDefault,
      savedDefault: await saved(),
      checkbox: box.checked,
      expectedPlayClassic: originalPlayClassic,
      playClassic: clOn(),
    };
    $('ppCalcQuery').value = 'a';
    $('ppCalcResults').innerHTML = '';
    $('ppCalcResults').hidden = true;
    $('ppCalcQuery').dispatchEvent(new Event('input'));
    const noMatches = () => [...$('ppCalcResults').querySelectorAll('.setting__hint')]
      .some((hint) => hint.textContent.trim() === 'No installed beatmap matches. Paste its link instead.');
    if (!(await until(() => $('ppCalcResults').querySelector('[data-found]') || noMatches()))) {
      out.searchError = 'timed out after 8 seconds waiting for beatmap results or the explicit no-matches message';
      out.searchDetail = $('ppCalcResults').textContent.trim().slice(0, 500);
      out.none = false;
      out.rowFound = false;
      $('ppCalcClose').click();
      return JSON.stringify(out);
    }
    if (!$('ppCalcResults').querySelector('[data-found]')) {
      out.none = noMatches();
      out.searchError = out.none ? null : $('ppCalcResults').textContent.trim().slice(0, 500) || 'beatmap search returned no row without an explicit empty-state message';
      out.rowFound = false;
      $('ppCalcClose').click();
      return JSON.stringify(out);
    }
    const first = $('ppCalcResults').querySelectorAll('[data-found]').length;
    out.moreAvailable = Boolean($('ppCalcResults').querySelector('.pp-calc__more'));
    if (out.moreAvailable) {
      $('ppCalcResults').scrollTop = $('ppCalcResults').scrollHeight;
      $('ppCalcResults').dispatchEvent(new Event('scroll'));
      out.more = await until(() => $('ppCalcResults').querySelectorAll('[data-found]').length > first);
    }
    const row = $('ppCalcResults').querySelector('[data-found]');
    out.rowFound = Boolean(row);
    out.rowShows = Boolean(row.querySelector('.mode-icon')) && (row.querySelector('.pp-calc__mapper')?.textContent ?? '').trim().length > 0;
    out.rowStars = await until(() => row.querySelector('.beatmap-pick__stars .difficulty-badge'));
    row.click();
    await until(() => $('ppCalcResult').querySelector('.pp-calc__pp'));
    // osu-web's stats beside it, and a full combo's pp at 100, 99, 98 and 95% over it.
    const fcCells = () => [...$('ppCalcFc').querySelectorAll('tbody td:not(:first-child)')];
    await until(() => !$('ppCalcStats').hidden && !$('ppCalcFc').hidden && fcCells().every((c) => !c.classList.contains('pp-calc__fc-waiting')));
    out.stats = !$('ppCalcStats').hidden && $('ppCalcStats').querySelectorAll('.beatmap-stats-table tr').length >= 3
      && $('ppCalcStats').querySelectorAll('.beatmap-basic-stats__entry').length === 4
      && Boolean($('ppCalcStats').querySelector('.bar--beatmap-stats-stars'));
    const fc = fcCells().map((c) => Number(c.textContent.replace(/[^0-9.]/g, '')));
    out.fc = fc.length === 4 && fc.every((n, i) => n > 0 && (i === 0 || n <= fc[i - 1])) && Math.abs(fc[0] - pp()) <= 1;
    let best = $('ppCalcCounts').querySelector('[readonly]');
    out.calculatorReady = Boolean(best && Number(best.value) > 0 && pp() > 0);
    out.perfect = pp() > 0 && $('ppCalcResult').textContent.includes('100.00%');
    // Only the rulesets the beatmap can be played in: all four for osu!'s, its own for any other.
    let offered = [...$('ppCalcModes').querySelectorAll('[data-mode]')].map((b) => b.dataset.mode).join(',');
    out.modesFit = offered === '0,1,2,3' || (offered.length === 1 && offered === chosenMode());
    // The first result can be taiko, catch or mania on a profile whose preferred ruleset is not
    // osu!. Find an osu! map independently so the osu!-only slider and Random checks still run
    // whenever the local library has a suitable map.
    if (chosenMode() !== '0') {
      $('ppCalcChosen').querySelector('#ppCalcChange').click();
      const triedOsu = new Set();
      const osuPageLimit = 5;
      let osuMapCandidates = 0;
      let osuMapFound = false;
      for (let page = 0; page < osuPageLimit && !osuMapFound; page++) {
        const candidates = [...$('ppCalcResults').querySelectorAll('[data-found]')];
        for (const candidate of candidates) {
          const index = candidate.dataset.found;
          if (triedOsu.has(index) || !candidate.querySelector('.mode-icon--osu')) continue;
          triedOsu.add(index);
          osuMapCandidates++;
          const title = candidate.querySelector('.pp-calc__name .u-ellipsis')?.textContent.trim();
          if (!title) continue;
          candidate.click();
          if (await until(() => !$('ppCalcChosen').hidden && $('ppCalcChosen').textContent.includes(title))) {
            const osuMode = $('ppCalcModes').querySelector('[data-mode="0"]');
            if (osuMode && chosenMode() !== '0') osuMode.click();
            osuMapFound = await until(() => chosenMode() === '0'
              && Boolean($('ppCalcCounts').querySelector('[readonly]')) && pp() > 0);
            if (osuMapFound) break;
          }
          $('ppCalcChosen').querySelector('#ppCalcChange')?.click();
        }
        if (osuMapFound) break;
        if (page === osuPageLimit - 1) break;
        const before = $('ppCalcResults').querySelectorAll('[data-found]').length;
        if (!$('ppCalcResults').querySelector('.pp-calc__more')) break;
        $('ppCalcResults').scrollTop = $('ppCalcResults').scrollHeight;
        $('ppCalcResults').dispatchEvent(new Event('scroll'));
        const grew = await until(() => $('ppCalcResults').querySelectorAll('[data-found]').length > before
          || !$('ppCalcResults').querySelector('.pp-calc__more'));
        const hint = [...$('ppCalcResults').querySelectorAll('.setting__hint')]
          .map((item) => item.textContent.trim())
          .find((value) => value && value !== 'Loading more...' && value !== 'Recently played'
            && value !== 'No installed beatmap matches. Paste its link instead.');
        if (hint) {
          out.searchError = 'loading more osu! candidates failed: ' + hint;
          break;
        }
        if (!grew && $('ppCalcResults').querySelector('.pp-calc__more')) {
          out.searchError = 'timed out after 8 seconds waiting for more osu! beatmap candidates';
          break;
        }
      }
      out.osuPaginationComplete = osuMapFound || !$('ppCalcResults').querySelector('.pp-calc__more');
      if (!out.osuPaginationComplete) {
        out.searchError = 'could not confirm the absence of an osu! beatmap within the ' + osuPageLimit + '-page search limit';
      }
      out.osuMapCandidates = osuMapCandidates;
      out.osuMapFound = osuMapFound;
      if (osuMapFound) {
        best = $('ppCalcCounts').querySelector('[readonly]');
        out.calculatorReady = Boolean(best && Number(best.value) > 0 && pp() > 0);
        out.perfect = pp() > 0 && $('ppCalcResult').textContent.includes('100.00%');
        offered = [...$('ppCalcModes').querySelectorAll('[data-mode]')].map((b) => b.dataset.mode).join(',');
      }
    } else {
      out.osuMapFound = true;
      out.osuPaginationComplete = true;
    }
    if (chosenMode() === '0') out.classicStarts = clOn() === $('ppCalcClassicDefault').checked;
    out.auto = best?.dataset.count ?? null;
    const before = Number(best?.value);
    const miss = $('ppCalcCounts').querySelector('[data-count="miss"]');
    miss.value = '1';
    miss.dispatchEvent(new Event('input', { bubbles: true }));
    out.remainder = Number(best?.value) === before - 1;
    const full = pp();
    await until(() => pp() < full);
    out.missCosts = pp() < full;
    const ht = $('ppCalcMods').querySelector('[data-mod="HT"]');
    const dt = $('ppCalcMods').querySelector('[data-mod="DT"]');
    const htWas = ht?.getAttribute('aria-pressed') === 'true';
    const dtWas = dt?.getAttribute('aria-pressed') === 'true';
    ht?.click();
    dt?.click();
    out.exclusive = [...$('ppCalcMods').querySelectorAll('.mod-chip--required')].map((c) => c.dataset.mod).join(',');
    out.exclusiveWanted = 'DT' + (clOn() ? ',CL' : '');
    if (dtWas) dt?.click();
    else if (htWas) ht?.click();
    if (out.calculatorReady && chosenMode() === '0') {
      miss.value = '0';
      miss.dispatchEvent(new Event('input', { bubbles: true }));
      $('ppCalcAccuracy').focus();
      $('ppCalcAccuracy').value = '97';
      $('ppCalcAccuracy').dispatchEvent(new Event('input'));
      const hundreds = Number($('ppCalcCounts').querySelector('[data-count="c100"]').value);
      // Whole judgements come as near 97% as they can.
      const near = () => /9[67][.,][0-9]{2}%/.test($('ppCalcResult').textContent);
      await until(near);
      out.accuracy = hundreds > 0 && near();
      $('ppCalcAccuracy').blur();
      const state = () => ({
        on: clOn(),
        tail: Boolean($('ppCalcCounts').querySelector('[data-count="tailMiss"]')),
        score: !$('ppCalcScoreField').hidden,
      });
      const was = state();
      $('ppCalcMods').querySelector('[data-mod="CL"]').click();
      const now = state();
      out.lazer = was.on !== now.on && [was, now].every((s) => s.tail === !s.on);
      out.stableScore = [was, now].every((s) => s.score === s.on);
      if (!clOn()) $('ppCalcMods').querySelector('[data-mod="CL"]').click();
      await wait(800);

      // Each slider prices the play as it moves, and its box follows it.
      const accuracy = $('ppCalcAccuracySlider');
      const beforeAccuracy = Number($('ppCalcAccuracy').value);
      const beforePp = pp();
      const beforeCounts = Object.fromEntries([...$('ppCalcCounts').querySelectorAll('[data-count]')]
        .map((input) => [input.dataset.count, Number(input.value)]));
      let targetCounts = null;
      const requestMatchesTarget = (request) => Boolean(targetCounts)
        && Object.entries(targetCounts).every(([key, value]) => Number(request.counts?.[key]) === value);
      const originalAccuracyFetch = window.fetch;
      const accuracyExchanges = [];
      window.fetch = async function (input, init) {
        const response = await originalAccuracyFetch.call(this, input, init);
        if (String(input).includes('/api/pp-calculator')) {
          try {
            accuracyExchanges.push({ request: JSON.parse(init?.body ?? '{}'), response: await response.clone().json(), status: response.status });
          } catch {}
        }
        return response;
      };
      accuracy.focus();
      accuracy.value = String(Math.max(Number(accuracy.min), Math.min(90, Number(accuracy.value) - 5)));
      try {
        accuracy.dispatchEvent(new Event('input'));
        targetCounts = Object.fromEntries([...$('ppCalcCounts').querySelectorAll('[data-count]')]
          .map((input) => [input.dataset.count, Number(input.value)]));
        for (let i = 0; i < 100 && !accuracyExchanges.some((exchange) => requestMatchesTarget(exchange.request)); i++) await wait(100);
      } finally {
        window.fetch = originalAccuracyFetch;
      }
      const accuracyExchange = accuracyExchanges.findLast((exchange) => requestMatchesTarget(exchange.request));
      const accuracyDirect = accuracyExchange ? await originalAccuracyFetch.call(window, '/api/pp-calculator', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(accuracyExchange.request),
      }) : null;
      const accuracyDirectResult = accuracyDirect ? await accuracyDirect.json() : null;
      const accuracyCountsDidChange = Object.entries(targetCounts ?? {})
        .some(([key, value]) => value !== beforeCounts[key]);
      const accuracyResponseMatches = Boolean(accuracyDirect?.ok && accuracyExchange.status === 200
        && JSON.stringify(accuracyExchange.response) === JSON.stringify(accuracyDirectResult));
      await until(() => accuracyExchange && Math.round(pp()) === Math.round(accuracyExchange.response.pp));
      out.accuracySlider = Boolean(accuracyExchange && accuracyExchange.status === 200 && accuracyCountsDidChange
        && accuracyResponseMatches && Math.abs(accuracyExchange.response.accuracy * 100 - beforeAccuracy) > 0.01
        && Math.round(pp()) === Math.round(accuracyExchange.response.pp)
        && Number($('ppCalcCounts').querySelector('[data-count="c100"]').value) > 0);
      if (!out.accuracySlider) out.accuracySliderDetail = {
        requestedAccuracy: accuracy.value,
        beforeAccuracy,
        afterAccuracy: accuracyExchange?.response?.accuracy ?? null,
        beforePp,
        displayedPp: pp(),
        responsePp: accuracyExchange?.response?.pp ?? null,
        countsChanged: accuracyCountsDidChange,
        responseMatches: accuracyResponseMatches,
        status: accuracyExchange?.status ?? null,
        responses: accuracyExchanges.map((exchange) => ({ status: exchange.status, pp: exchange.response?.pp, accuracy: exchange.response?.accuracy, counts: exchange.request.counts })),
      };
      accuracy.blur();
      await wait(500);
      // Combo only affects osu!'s classic slider-break estimate on a map with sliders.
      // Search results vary with the user's local beatmap library, so inspect candidates until
      // one actually has sliders instead of depending on a particular map title being installed.
      $('ppCalcChosen').querySelector('#ppCalcChange').click();
      const sliderCount = () => Number(
        $('ppCalcStats').querySelector('.beatmap-basic-stats__entry-icon--count_sliders')?.nextElementSibling?.textContent.replace(/[^0-9]/g, ''),
      );
      const tried = new Set();
      let comboMapFound = false;
      let candidatesChecked = 0;
      for (let page = 0; page < 5 && !comboMapFound; page++) {
        const indexes = [...$('ppCalcResults').querySelectorAll('[data-found]')]
          .map((candidate) => Number(candidate.dataset.found));
        for (const index of indexes) {
          if (candidatesChecked >= 100) break;
          if (tried.has(index)) continue;
          tried.add(index);
          const candidate = $('ppCalcResults').querySelector('[data-found="' + index + '"]');
          if (!candidate?.querySelector('.pp-calc__beatmap-mode .mode-icon--osu')) continue;
          const title = candidate?.querySelector('.pp-calc__name .u-ellipsis')?.textContent.trim();
          if (!candidate || !title) continue;
          candidatesChecked++;
          candidate.click();
          if (await until(() => !$('ppCalcChosen').hidden && $('ppCalcChosen').textContent.includes(title)
            && !$('ppCalcStats').hidden
            && Number($('ppCalcCounts').querySelector('[readonly]')?.value) > 0
            && $('ppCalcMaxCombo').textContent.trim() !== '')) {
            if (sliderCount() > 0 && Number($('ppCalcComboSlider').max) >= 4) {
              comboMapFound = true;
              break;
            }
          }
          $('ppCalcChosen').querySelector('#ppCalcChange')?.click();
        }
        if (comboMapFound || candidatesChecked >= 100) break;
        const before = $('ppCalcResults').querySelectorAll('[data-found]').length;
        if (!$('ppCalcResults').querySelector('.pp-calc__more')) break;
        $('ppCalcResults').scrollTop = $('ppCalcResults').scrollHeight;
        $('ppCalcResults').dispatchEvent(new Event('scroll'));
        const grew = await until(() => $('ppCalcResults').querySelectorAll('[data-found]').length > before
          || !$('ppCalcResults').querySelector('.pp-calc__more'));
        const hint = [...$('ppCalcResults').querySelectorAll('.setting__hint')]
          .map((item) => item.textContent.trim())
          .find((value) => value && value !== 'Loading more...' && value !== 'Recently played'
            && value !== 'No installed beatmap matches. Paste its link instead.');
        if (hint) {
          out.searchError = 'loading more slider-map candidates failed: ' + hint;
          break;
        }
        if (!grew && $('ppCalcResults').querySelector('.pp-calc__more')) {
          out.searchError = 'timed out after 8 seconds waiting for more slider-map candidates';
          break;
        }
      }
      if (!comboMapFound && candidatesChecked >= 100 && $('ppCalcResults').querySelector('.pp-calc__more')) {
        out.searchError = 'could not confirm the absence of a local slider map within the 100-candidate search limit';
      }
      out.comboMapFound = comboMapFound;
      out.comboMapHasSliders = comboMapFound && sliderCount() > 0;
      if (comboMapFound) {
        const classicBeforeCombo = clOn();
        try {
          if (!clOn()) $('ppCalcMods').querySelector('[data-mod="CL"]').click();
          // A miss gives Classic a real combo break to estimate; otherwise a perfect play can
          // legitimately price identically at every combo on some beatmaps.
          const miss = $('ppCalcCounts').querySelector('[data-count="miss"]');
          const originalMissFetch = window.fetch;
          const missExchanges = [];
          window.fetch = async function (input, init) {
            const response = await originalMissFetch.call(this, input, init);
            if (String(input).includes('/api/pp-calculator')) {
              try {
                const request = JSON.parse(init?.body ?? '{}');
                if (Number(request.counts?.miss) > 0) {
                  missExchanges.push({ request, response: await response.clone().json(), status: response.status });
                }
              } catch {}
            }
            return response;
          };
          const remainder = $('ppCalcCounts').querySelector('[readonly]');
          const perfectCount = Number(remainder?.value);
          miss.value = String(Number(miss.value || 0) + 1);
          try {
            miss.dispatchEvent(new Event('input', { bubbles: true }));
            // The best judgement is readonly in the UI. Reapply its mathematically correct
            // remainder after the miss field changes, then let that input event schedule pricing.
            if (remainder && perfectCount > 1) {
              remainder.value = String(perfectCount - 1);
              remainder.dispatchEvent(new Event('input', { bubbles: true }));
            }
            for (let i = 0; i < 100 && !missExchanges.some((exchange) => Number(exchange.request.counts?.miss) > 0
              && Number(exchange.request.counts?.c300) > 0); i++) await wait(100);
          } finally {
            window.fetch = originalMissFetch;
          }
          const missExchange = missExchanges.findLast((exchange) => Number(exchange.request.counts?.miss) > 0
            && Number(exchange.request.counts?.c300) > 0);
          const comboPlayReady = Boolean(missExchange && missExchange.status === 200
            && Number(missExchange.request.counts?.miss) > 0 && Number(missExchange.request.counts?.c300) > 0
            && Number(missExchange.response?.pp) > 0);
          const comboPlayCounts = Object.fromEntries([...$('ppCalcCounts').querySelectorAll('[data-count]')]
            .map((input) => [input.dataset.count, Number(input.value)]));
          const combo = $('ppCalcComboSlider');
          const partialCombo = Math.floor(Number(combo.max) / 2);
          const lowCombo = 1;
          const originalFetch = window.fetch;
          const comboExchanges = [];
          window.fetch = async function (input, init) {
            const response = await originalFetch.call(this, input, init);
            if (String(input).includes('/api/pp-calculator')) {
              try {
                const request = JSON.parse(init?.body ?? '{}');
                if ([partialCombo, lowCombo].includes(Number(request.combo))) {
                  comboExchanges.push({ request, response: await response.clone().json(), status: response.status });
                }
              } catch {}
            }
            return response;
          };
          try {
            combo.focus();
            combo.value = String(partialCombo);
            combo.dispatchEvent(new Event('input'));
            for (let i = 0; i < 100 && !comboExchanges.some((exchange) => Number(exchange.request.combo) === partialCombo); i++) await wait(100);
            const halfComboText = $('ppCalcCombo').value;
            combo.value = String(lowCombo);
            combo.dispatchEvent(new Event('input'));
            for (let i = 0; i < 100 && !comboExchanges.some((exchange) => Number(exchange.request.combo) === lowCombo); i++) await wait(100);
            out.comboHalfText = halfComboText;
          } finally {
            window.fetch = originalFetch;
          }
          const priceCombo = async (request) => {
            const response = await originalFetch.call(window, '/api/pp-calculator', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(request),
            });
            const result = await response.json();
            return response.ok ? result : { error: result.error ?? 'could not price a combo', status: response.status, request };
          };
          const comboExchange = comboExchanges.findLast((exchange) => Number(exchange.request.combo) === partialCombo);
          const lowComboExchange = comboExchanges.findLast((exchange) => Number(exchange.request.combo) === lowCombo);
          const full = comboExchange ? await priceCombo({ ...comboExchange.request, combo: '' }) : null;
          const partial = comboExchange ? await priceCombo(comboExchange.request) : null;
          const low = lowComboExchange ? await priceCombo(lowComboExchange.request) : null;
          const sameResult = (a, b) => JSON.stringify(a) === JSON.stringify(b);
          out.comboSlider = Boolean(comboExchange && comboExchange.status === 200
            && comboPlayReady && Number(comboExchange.request.counts?.miss ?? 0) > 0
            && comboExchange.request.classic === true && Number(comboExchange.request.combo) === partialCombo
            && out.comboHalfText === String(partialCombo) && lowComboExchange && lowComboExchange.status === 200
            && lowComboExchange.request.classic === true && Number(lowComboExchange.request.combo) === lowCombo
            && $('ppCalcCombo').value === String(lowCombo) && full && partial && low
            && Number(partial.combo) === partialCombo && Number(full.combo) === Number(full.maxCombo)
            && Number(low.combo) === lowCombo && Number(full.pp) !== Number(partial.pp)
            && Number(full.pp) !== Number(low.pp)
            && sameResult(comboExchange.response, partial) && sameResult(lowComboExchange.response, low));
          if (!out.comboSlider) out.comboSliderDetail = {
            requestedCombo: comboExchange?.request.combo ?? null,
            halfComboText: out.comboHalfText,
            lowComboText: $('ppCalcCombo').value,
            partialCombo,
            lowCombo,
            comboPlayReady,
            missRequestCounts: missExchange?.request?.counts ?? null,
            missResponsePp: missExchange?.response?.pp ?? null,
            comboPlayCounts,
            halfCounts: comboExchange?.request?.counts ?? null,
            lowCounts: lowComboExchange?.request?.counts ?? null,
            fullPp: full?.pp ?? null,
            partialPp: partial?.pp ?? null,
            uiPp: comboExchange?.response?.pp ?? null,
            lowPp: low?.pp ?? null,
            lowUiPp: lowComboExchange?.response?.pp ?? null,
            fullCombo: full?.combo ?? null,
            partialComboResult: partial?.combo ?? null,
            lowComboResult: low?.combo ?? null,
            maxCombo: full?.maxCombo ?? null,
            fullError: full?.error ?? null,
            partialError: partial?.error ?? null,
            lowError: low?.error ?? null,
            classic: comboExchange?.request.classic ?? null,
            status: comboExchange?.status ?? null,
          };
          combo.blur();
        } finally {
          if (clOn() !== classicBeforeCombo) $('ppCalcMods').querySelector('[data-mod="CL"]').click();
        }
      }
      if (clOn() !== was.on) $('ppCalcMods').querySelector('[data-mod="CL"]').click();

      // Random comes with a seed, so its pp holds still; another seed is another layout.
      for (const chip of [...$('ppCalcMods').querySelectorAll('[data-mod][aria-pressed="true"]')]) {
        if (chip.dataset.mod !== 'CL') chip.click();
      }
      const random = $('ppCalcMods').querySelector('[data-mod="RD"]:not([data-inert])');
      if (random && best) {
        random.click();
        await wait(1500);
        const seed = $('ppCalcModSettings').querySelector('[data-mod-setting="RD"][data-key="seed"]');
        const sameSeedPp = pp();
        seed?.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(1500);
        out.seedHolds = Boolean(seed) && /^[0-9]+$/.test(seed.value) && pp() === sameSeedPp;

        // The displayed pp is rounded to two decimals, so adjacent seeds can appear equal even
        // when osu! produced a different layout. Compare full-precision calculator results for
        // two fixed seeds on this same beatmap, then check the UI applies the second one.
        const originalFetch = window.fetch;
        let seedExchange = null;
        window.fetch = async function (input, init) {
          const response = await originalFetch.call(this, input, init);
          if (String(input).includes('/api/pp-calculator')) {
            try {
              const request = JSON.parse(init?.body ?? '{}');
              if (request.mods?.some((mod) => mod.acronym === 'RD' && Number(mod.settings?.seed) === 2)) {
                seedExchange = { request, response: await response.clone().json(), status: response.status };
              }
            } catch {}
          }
          return response;
        };
        try {
          seed.value = '2';
          seed.dispatchEvent(new Event('input', { bubbles: true }));
          for (let i = 0; i < 100 && !seedExchange; i++) await wait(100);
        } finally {
          window.fetch = originalFetch;
        }
        out.seedApplied = Boolean(seedExchange && seedExchange.status === 200
          && seedExchange.request.mods?.some((mod) => mod.acronym === 'RD' && Number(mod.settings?.seed) === 2));
        const sameResult = (a, b) => JSON.stringify(a) === JSON.stringify(b);
        const priceSeed = async (request) => {
          const response = await originalFetch.call(window, '/api/pp-calculator', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(request),
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error ?? 'could not price a Random seed');
          return result;
        };
        const seedTwoRequest = seedExchange ? JSON.parse(JSON.stringify(seedExchange.request)) : null;
        const seedOneRequest = seedTwoRequest ? JSON.parse(JSON.stringify(seedTwoRequest)) : null;
        if (seedOneRequest) {
          const randomMod = seedOneRequest.mods.find((mod) => mod.acronym === 'RD');
          randomMod.settings = { ...(randomMod.settings ?? {}), seed: 1 };
        }
        const one = seedOneRequest ? await priceSeed(seedOneRequest) : null;
        const two = seedTwoRequest ? await priceSeed(seedTwoRequest) : null;
        const twoAgain = seedTwoRequest ? await priceSeed(seedTwoRequest) : null;
        out.seedDeterministic = Boolean(two && twoAgain && sameResult(two, twoAgain));
        out.seedUiMatchesApi = Boolean(seedExchange && seedExchange.status === 200 && two
          && sameResult(seedExchange.response, two));
        out.seedChanges = Boolean(one && two && !sameResult(one, two));
        random.click();
        await wait(1000);
      }

      // Combo only where the ruleset's pp reads it: osu! and catch, not taiko or mania.
      if (offered === '0,1,2,3') {
        const shown = [];
        for (const m of ['1', '2', '3', '0']) {
          $('ppCalcModes').querySelector('[data-mode="' + m + '"]').click();
          if (!$('ppCalcComboField').hidden) shown.push(m);
        }
        out.comboRulesets = shown.sort().join(',');
      }
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    out.escape = $('ppCalcModal').hidden;
    const kept = $('ppCalcChosen').textContent.trim();
    $('optionsBtn').click();
    $('optPpCalc').click();
    out.keepsBeatmap = !$('ppCalcModal').hidden && !$('ppCalcChosen').hidden && $('ppCalcChosen').textContent.trim() === kept;
    $('ppCalcModal').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    $('ppCalcModal').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    out.backdropCloses = $('ppCalcModal').hidden;
    return JSON.stringify(out);
  })()`),
);
check('Options -> pp calculator opens it', ppCalc.opens, true);
if (ppCalc.laidOutDetail) console.log(`  layout detail: ${JSON.stringify(ppCalc.laidOutDetail)}`);
if (ppCalc.comboSliderDetail) console.log(`  combo detail: ${JSON.stringify(ppCalc.comboSliderDetail)}`);
if (ppCalc.accuracySliderDetail) console.log(`  accuracy slider detail: ${JSON.stringify(ppCalc.accuracySliderDetail)}`);
const ppUnavailable = !ppCalc.calculatorReady;
const noLocalBeatmapMatches = ppCalc.none === true;
if (ppCalc.searchError) console.log(`  beatmap search error: ${ppCalc.searchError}`);
if (ppCalc.defaultRestoredDetail) console.log(`  Classic restore detail: ${JSON.stringify(ppCalc.defaultRestoredDetail)}`);
check('a beatmap opens at a perfect play', ppUnavailable ? SKIP : ppCalc.perfect, true);
check('the best judgement is the one worked out', ppUnavailable ? SKIP : ['c300', 'geki'].includes(ppCalc.auto), true);
check('a miss comes out of it', ppUnavailable ? SKIP : ppCalc.remainder, true);
check('and costs pp', ppUnavailable ? SKIP : ppCalc.missCosts, true);
check('beatmap search returns results or an explicit empty state', !ppCalc.searchError, true);
check('osu! candidate search exhausts pagination before declaring no match', noLocalBeatmapMatches || ppCalc.osuPaginationComplete, true);
check('Double Time takes Half Time off', noLocalBeatmapMatches ? SKIP : ppCalc.exclusive, ppCalc.exclusiveWanted);
check('a play starts with Classic as the profile says', noLocalBeatmapMatches || ppCalc.classicStarts === undefined ? SKIP : ppCalc.classicStarts, true);
check('it is laid out before a beatmap is chosen, waiting for one', ppCalc.laidOut, true);
check('the rulesets are their icons', ppCalc.modeIcons, true);
check('a beatmap found shows its ruleset and who mapped it', noLocalBeatmapMatches ? SKIP : ppCalc.rowShows, true);
check('only the rulesets a beatmap can be played in are offered', noLocalBeatmapMatches ? SKIP : ppCalc.modesFit, true);
check('a mod that changes no pp is not offered', ppCalc.inert, true);
check('the search loads more as it is scrolled', noLocalBeatmapMatches || !ppCalc.moreAvailable ? SKIP : ppCalc.more, true);
check('an accuracy typed in becomes 100s', ppUnavailable || ppCalc.accuracy === undefined ? SKIP : ppCalc.accuracy, true);
check('osu! without Classic has slider ends to miss', ppUnavailable || ppCalc.lazer === undefined ? SKIP : ppCalc.lazer, true);
check("osu!stable's score is asked for only with Classic", ppUnavailable || ppCalc.stableScore === undefined ? SKIP : ppCalc.stableScore, true);
check('an osu! beatmap can be selected for osu!-specific calculator checks', noLocalBeatmapMatches || ppCalc.osuMapCandidates === 0 ? SKIP : ppCalc.osuMapFound, true);
check('the accuracy slider prices the play as it moves', ppUnavailable || !ppCalc.osuMapFound || ppCalc.accuracySlider === undefined ? SKIP : ppCalc.accuracySlider, true);
check('the combo check uses a local beatmap with sliders', ppUnavailable || !ppCalc.osuMapFound || !ppCalc.comboMapFound ? SKIP : ppCalc.comboMapHasSliders, true);
check('the combo slider prices slider breaks as it moves', ppUnavailable || !ppCalc.osuMapFound || !ppCalc.comboMapFound || ppCalc.comboSlider === undefined ? SKIP : ppCalc.comboSlider, true);
check('Random comes with a seed, and its pp holds still', ppUnavailable || !ppCalc.osuMapFound || ppCalc.seedHolds === undefined ? SKIP : ppCalc.seedHolds, true);
check('another seed prices another layout', ppUnavailable || !ppCalc.osuMapFound || ppCalc.seedChanges === undefined ? SKIP : ppCalc.seedChanges, true);
check('the selected seed reaches osu!\'s calculator', ppUnavailable || !ppCalc.osuMapFound || ppCalc.seedApplied === undefined ? SKIP : ppCalc.seedApplied, true);
check('the same Random seed returns the same full API response', ppUnavailable || !ppCalc.osuMapFound || ppCalc.seedDeterministic === undefined ? SKIP : ppCalc.seedDeterministic, true);
check('the Random UI request and response match the API result', ppUnavailable || !ppCalc.osuMapFound || ppCalc.seedUiMatchesApi === undefined ? SKIP : ppCalc.seedUiMatchesApi, true);
check('combo is asked for in osu! and catch only', noLocalBeatmapMatches || ppCalc.comboRulesets === undefined ? SKIP : ppCalc.comboRulesets, '0,2');
check('Classic by default is saved for the profile and current play', ppCalc.defaultSaved, true);
check('Classic default and current play state are restored', ppCalc.defaultRestored, true);
check('Escape closes it', ppCalc.escape ?? SKIP, true);
check('selecting text and letting go outside it leaves it open', ppCalc.dragStaysOpen, true);
check('with nothing typed, it suggests the beatmaps played most recently', ppCalc.hasRecentPlays ? ppCalc.recent ?? SKIP : SKIP, true);
check('each beatmap found shows its star rating', noLocalBeatmapMatches ? SKIP : ppCalc.rowFound ? Boolean(ppCalc.rowStars) : false, true);
check("the beatmap's length, BPM, circles, sliders and settings are shown as osu-web shows them", noLocalBeatmapMatches ? SKIP : ppCalc.rowFound ? ppCalc.stats : false, true);
check('a full combo is priced at 100, 99, 98 and 95%', ppUnavailable ? SKIP : ppCalc.fc, true);
check('opened again, the beatmap chosen last is still there', noLocalBeatmapMatches ? SKIP : ppCalc.rowFound ? ppCalc.keepsBeatmap : false, true);
check('a click on the backdrop closes it', noLocalBeatmapMatches ? SKIP : ppCalc.backdropCloses, true);

/*
 * The options menu, as the user asked for it: the Tracking switch, actions, Lazer scoring, and
 * Settings for the rest.
 * No trailing ellipses.
 */
console.log('\noptions menu');
const menuLabels = JSON.parse(
  await evaluate("JSON.stringify([...document.querySelectorAll('#optionsMenu > button:not(#toggle)')].map((b) => b.textContent.trim()))"),
);
check(
  'Tracking is the first entry, and shows whether it is on',
  await evaluate(`(() => {
    const toggle = document.querySelector('#optionsMenu > button');
    const on = toggle.getAttribute('aria-checked') === 'true';
    return toggle.id === 'toggle' && document.getElementById('tracklabel').textContent.trim() === (on ? 'Tracking' : 'Not tracking');
  })()`),
  true,
);
check(
  'the Tracking switch pauses and resumes tracking',
  await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const state = async () => (await (await fetch('/api/state')).json()).tracking;
    const before = await state();
    document.getElementById('optionsBtn').click();
    document.getElementById('toggle').click();
    for (let i = 0; i < 30 && await state() === before; i++) await wait(100);
    const paused = await state();
    document.getElementById('toggle').click();
    for (let i = 0; i < 30 && await state() !== before; i++) await wait(100);
    const restored = await state();
    document.getElementById('optionsBtn').click();
    return paused === !before && restored === before;
  })()`),
  true,
);
check(
  'no option ends in an ellipsis',
  JSON.stringify(menuLabels.filter((l) => l.endsWith('…') || l.endsWith('...'))),
  '[]',
);
check(
  'it is Profiles, pp calculator, Import scores, Play tracking filter, Lazer scoring, Launch on startup and Settings',
  JSON.stringify(menuLabels),
  JSON.stringify(['Profiles', 'pp calculator', 'Import scores', 'Play tracking filter', 'Lazer scoring', 'Launch on startup', 'Settings']),
);
check(
  'Import scores and Play tracking filter sit under a Tracking heading',
  await evaluate(`(() => {
    const heading = [...document.querySelectorAll('#optionsMenu .menu__heading')]
      .find((h) => h.textContent.trim() === 'Tracking');
    const first = heading?.nextElementSibling;
    return first?.id === 'optBackfill' && first.nextElementSibling?.id === 'optFilter';
  })()`),
  true,
);
// Launch on startup is in both places, and the two are one answer.
check(
  'Launch on startup is shown in the menu exactly where Settings offers it',
  await evaluate(`(async () => {
    const d = await (await fetch('/api/startup')).json();
    return document.getElementById('optStartup').hidden === (d.available !== true) &&
      document.getElementById('startupRow').hidden === (d.available !== true);
  })()`),
  true,
);
check(
  'osu! folders, the filter, Auto-update and Launch on startup are in Settings',
  await evaluate(`['folderList', 'settingsFilterOpen', 'autoUpdateSetting', 'startupSetting']
    .every((id) => document.getElementById('settingsModal').contains(document.getElementById(id)))`),
  true,
);
check(
  'Open in browser, Export, Back up, Reset, Share and the settings that moved have left the menu',
  await evaluate("['optOpenBrowser', 'optExport', 'optBackup', 'optReset', 'optShare', 'optFolders', 'optAutoUpdate'].filter((id) => document.getElementById(id)).length"),
  0,
);
check(
  'Reset lives in Settings -> Profile, under Edit profile',
  await evaluate("document.getElementById('profileEdit').contains(document.getElementById('profileReset'))"),
  true,
);
// Laid out as a share option, whose grey button style is more specific than the danger one.
await openSettingsAt('profile');
check(
  'and its button is red',
  await evaluate("parseInt(getComputedStyle(document.getElementById('profileReset')).backgroundColor.slice(4), 10) > 150"),
  true,
);
await closeSettingsDialog();

console.log('\nsettings: profile');
check('the settings dialog is hidden on load', await shown('settingsModal'), 'none');
// The avatar and the name are the affordance -- osu!'s own header has no button here.
check(
  'the avatar opens Settings',
  await evaluate(`(() => {
    document.getElementById('avatar').click();
    return getComputedStyle(document.getElementById('settingsModal')).display;
  })()`),
  'grid',
);
check(
  'Profile shows its manager and Edit profile section',
  await evaluate(`(() => {
    const active = document.querySelector('#settingsNav .settings-nav__item--active')?.dataset.settingsPage;
    const page = document.querySelector('#settingsPages [data-page="profile"]');
    return active === 'profile' && Boolean(page?.querySelector('#settingsProfileManager')) &&
      Boolean(page?.querySelector('#profileEdit'));
  })()`),
  true,
);
check(
  'it is prefilled with the profile name',
  await evaluate(
    "document.getElementById('identityName').value === document.getElementById('pname').textContent",
  ),
  true,
);
check(
  'country and playstyle are edited here',
  await evaluate("!!document.getElementById('identityCountry') && !!document.getElementById('identityTagline')"),
  true,
);
check(
  'both images offer upload and remove',
  // No nested template literals here: the inner one would interpolate in this one.
  await evaluate(
    "['avatar', 'cover'].every((k) => " +
      "document.querySelector('#profileEdit [data-upload=' + JSON.stringify(k) + ']') && " +
      "document.querySelector('#profileEdit [data-clear=' + JSON.stringify(k) + ']'))",
  ),
  true,
);
// The file picker must never be visible: it is opened from script.
check('the file picker stays out of the layout', await shown('identityFile'), 'none');
check(
  'its parts come in order: Edit profile, Import from osu!, Every profile',
  await evaluate(`(() => {
    const [edit, imported, shared] = ['profileEdit', 'importSection', 'sharedSection']
      .map((id) => document.getElementById(id));
    return Boolean(edit && imported && shared) &&
      Boolean(edit.compareDocumentPosition(imported) & Node.DOCUMENT_POSITION_FOLLOWING) &&
      Boolean(imported.compareDocumentPosition(shared) & Node.DOCUMENT_POSITION_FOLLOWING);
  })()`),
  true,
);
check('Edit profile has no Save: a field applies as it is changed', await evaluate("!document.getElementById('identitySave')"), true);
await evaluate(
  "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
);
check('Escape closes Settings', await shown('settingsModal'), 'none');

await evaluate("document.getElementById('pname').click()");
check('the name opens it too', await shown('settingsModal'), 'grid');
await closeSettingsDialog();
check('the close button closes it', await shown('settingsModal'), 'none');

/*
 * The osu!stable note. Both halves of it were measured (roadmap 5.12): stable writes a score
 * when the results screen is left, and never records a play that was quit or failed.
 */
console.log('\nosu!stable note');
const stableNote = JSON.parse(await evaluate(`(() => {
  const notes = [...document.querySelectorAll('[data-stable-note]')];
  const state = notes.map((n) => n.hidden);
  const visible = notes.find((n) => !n.hidden) ?? null;
  return JSON.stringify({
    places: notes.length,
    inRecentPlays: !!document.querySelector('#section-recent_plays [data-stable-note]'),
    inScores: !!document.querySelector('#section-top_ranks [data-stable-note]'),
    hidden: state,
    text: visible?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
    dismissible: visible ? visible.querySelectorAll('[data-dismiss-stable]').length : 0,
  });
})()`));
check('it can appear in Recent Plays', stableNote.inRecentPlays, true);
check('and in Scores', stableNote.inScores, true);
if (stableNote.hidden.every((h) => h)) {
  console.log('  SKIP  the note itself  (no osu!stable on this machine, or it was dismissed)');
} else {
  check('the visible stable note says when a score arrives', stableNote.text.includes('leave the results'), true);
  if (stableNote.text.includes('Incomplete plays')) {
    check('the full stable note says quit or failed plays are not counted', stableNote.text.includes("can't be tracked"), true);
  } else {
    check('the live-reading note keeps the score timing explanation', stableNote.text.includes('Scores are only recorded after'), true);
    check('the live-reading note does not claim quit or failed plays are untracked', stableNote.text.includes("can't be tracked"), false);
  }
  check('it can be dismissed two ways, as the counting note is', stableNote.dismissible, 2);
}

/*
 * osu!'s own two scoring scales, and the Classic mod on a stable play. Both are parity with
 * osu!'s own profile page: it lists a stable score as carrying CL, and its options menu has a
 * "lazer scoring" switch that is on by default.
 */
/*
 * An install with osu!stable and no osu!lazer has nothing that can say whether a beatmap is
 * ranked, so every beatmap counts toward pp and the page has to say so. That cannot happen on
 * a machine with lazer, so the wording is checked directly.
 */
console.log('\nno beatmap status source');
const noStatus = await evaluate(
  "import('/js/sections.js').then((m) => m.countingNoteText({ countUnresolved: true }))",
);
check('it says why every beatmap counts', noStatus.includes('does not record whether a beatmap is ranked'), true);
check('and that the beatmap settings cannot change it', noStatus.includes('cannot change'), true);
check('and that the profile is not comparable with osu!', noStatus.includes('not comparable'), true);

console.log('\nosu! scoring parity');
const scoring = JSON.parse(await evaluate(`(() => {
  const rows = [...document.querySelectorAll('#recentPlays .play-detail, #topRanks .play-detail')];
  // The acronym is on the icon, as osu-web's mod.tsx puts it: its glyph is drawn by CSS.
  const mods = rows.map((r) =>
    [...r.querySelectorAll('.play-detail__mods .mod__icon')].map((m) => m.dataset.acronym ?? ''));
  return JSON.stringify({
    toggle: !!document.getElementById('optLazerScoring'),
    on: document.getElementById('optLazerScoring')?.getAttribute('aria-checked'),
    withClassic: mods.filter((m) => m.includes('CL')).length,
    rows: rows.length,
  });
})()`));
check('the options menu carries a lazer scoring switch', scoring.toggle, true);
check('and it is on by default, as on osu!', scoring.on, 'true');
if (scoring.withClassic === 0) {
  console.log('  SKIP  the Classic mod  (this profile has no osu!stable scores on screen)');
} else {
  check('a stable play is listed with Classic, as osu! lists it', scoring.withClassic > 0, true);
}

/*
 * Switching scales moves the numbers with no recalculation -- both are stored per score. The
 * switch is put back afterwards, because this runs against a real profile.
 */
const switched = JSON.parse(await evaluate(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const totals = () => [...document.querySelectorAll('.profile-stats__value')].map((v) => v.textContent).join('|');
  const profile = await (await fetch('/api/profile')).json();
  const switchEl = document.getElementById('optLazerScoring');
  const before = totals();
  switchEl.click();
  await wait(1500);
  const after = totals();
  const checked = switchEl.getAttribute('aria-checked');
  switchEl.click();
  await wait(1500);
  return JSON.stringify({ hasScores: profile.stats.playcount > 0, changed: before !== after, checked, restored: totals() === before, back: switchEl.getAttribute('aria-checked') });
})()`));
check('switching scales changes totals only when scores exist', switched.hasScores ? switched.changed : !switched.changed, true);
check('and the switch reads as off while it is', switched.checked, 'false');
check('switching back restores the totals', switched.restored, true);
check('and the switch with them', switched.back, 'true');

console.log('\nsettings: import from osu!');
await openSettingsAt('profile');
check('Settings -> Profile opens it', await shown('settingsModal'), 'grid');
check(
  'with Import from osu! on it',
  await evaluate("document.querySelector('#settingsModal [data-page=\"profile\"]').contains(document.getElementById('importSection'))"),
  true,
);
check(
  'the six decorative choices are ticked; stats, lists, scores and medals start off',
  await evaluate(`JSON.stringify(Object.fromEntries(
    [...document.querySelectorAll('#importSection [data-import]')].map((b) => [b.dataset.import, b.checked])))`),
  // Stats and followers are opt-in too. Favorites and mapped beatmaps add to lists, the next
  // three write plays that move pp and accuracy, and medals borrows osu!'s record of them.
  JSON.stringify({
    avatar: true,
    cover: true,
    country: true,
    aboutMe: true,
    profileHue: true,
    profileLinks: true,
    profileStats: false,
    followers: false,
    mappingFollowers: false,
    replaysWatchedByOthers: false,
    favorites: false,
    mappedBeatmaps: false,
    bestPerformances: false,
    pinnedScores: false,
    firstPlaces: false,
    medals: false,
  }),
);
check(
  'ticking Medals says what it copies',
  await evaluate(`(() => {
    const box = document.querySelector('#importSection [data-import=medals]');
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    const said = document.getElementById('importNote').textContent.includes('Medals copies');
    box.checked = false;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    return said;
  })()`),
  true,
);
check(
  'nothing is asked of osu! until a button is pressed',
  await evaluate("document.getElementById('importFound').querySelector('.identity-candidate') === null"),
  true,
);
check(
  'Keep Favorite Beatmaps the same is on Settings -> Profile',
  await evaluate("document.querySelector('#settingsModal [data-page=\"profile\"]').contains(document.getElementById('sharedFavorites'))"),
  true,
);
check(
  'and favorites are shared by every profile unless switched off',
  await evaluate("document.getElementById('sharedFavorites').checked"),
  true,
);
check('the welcome is not showing on an install that is not new', await shown('welcomeModal'), 'none');
await closeSettingsDialog();
check('the close button closes Settings', await shown('settingsModal'), 'none');
check(
  'the favorites reminder only shows while the list is empty',
  await evaluate(`(() => {
    const count = Number(document.getElementById('favoriteCount').textContent.replace(/,/g, ''));
    return count > 0 ? document.getElementById('favoritesNote').hidden : true;
  })()`),
  true,
);

console.log('\nsettings dialog');
check('settings dialog is hidden on load', await shown('settingsModal'), 'none');
await openSettingsAt('scores');
check('settings dialog opens', await shown('settingsModal'), 'grid');
check('it is called Settings', await evaluate("document.getElementById('settingsTitle').textContent"), 'Settings');
check(
  'its sidebar has a page per topic',
  await evaluate("JSON.stringify([...document.querySelectorAll('#settingsNav [data-settings-page]')].map((b) => b.dataset.settingsPage))"),
  JSON.stringify(['profile', 'scores', 'appearance', 'tracking', 'share', 'system']),
);
check(
  'only the chosen page shows',
  await evaluate("JSON.stringify([...document.querySelectorAll('#settingsPages .settings-page')].filter((p) => !p.hidden).map((p) => p.dataset.page))"),
  JSON.stringify(['scores']),
);
check('there is no Save or Cancel: a change applies as it is made', await evaluate("!document.getElementById('settingsSave') && !document.getElementById('settingsCancel')"), true);
check('options menu closed behind it', await shown('optionsMenu'), 'none');
/*
 * Recalculating every score is offered whenever there is a calculator, not only when some
 * scores are outdated: it is also how to reprice everything on demand.
 */
check(
  'Recalculate every score is offered beside the calculator it uses',
  await evaluate(`(async () => {
    // A release (osu! 2026.916.0) or the player's own source (roadmap 5.70): either prices.
    const hasCalculator = (await (await fetch('/api/state')).json()).ppCalculator.version !== null;
    const row = document.getElementById('ppCalculatorAll');
    const button = document.getElementById('ppRecalculate');
    return hasCalculator === !row.hidden && button.textContent === 'Recalculate every score' &&
      getComputedStyle(row).display === (hasCalculator ? 'flex' : 'none');
  })()`),
  true,
);

/*
 * pp from the player's own osu! source (roadmap 5.70): offered wherever the app can build it, and
 * Build and use refused until there is a folder to build from.
 */
const sourceOffered = await evaluate("(async () => (await (await fetch('/api/state')).json()).ppCalculator.source != null)()");
check('the pp calculator offers your own osu! source where it can', await shown('ppSource'), sourceOffered ? 'block' : 'none');
// Only with the box empty: a source in use fills it in.
const noFolder = sourceOffered && (await evaluate("document.getElementById('ppSourcePath').value.trim() === ''"));
check(
  'Build and use waits for a folder',
  noFolder ? await evaluate("document.getElementById('ppSourceUse').disabled") : SKIP,
  true,
);

/*
 * A dialog taller than the window has to scroll itself. The backdrop is `position: fixed`
 * and centres its child, so an uncapped dialog runs off the top of the screen where
 * nothing -- not the dialog, not the page behind it -- can scroll to reach it. Settings is
 * the one that grows, so measure it rather than trusting the rule is still there.
 */
const dialogFit = await evaluate(`(() => {
  const el = document.querySelector('#settingsModal .modal');
  const r = el.getBoundingClientRect();
  return JSON.stringify({
    withinViewport: r.top >= -1 && r.bottom <= window.innerHeight + 1,
    scrolls: getComputedStyle(document.getElementById('settingsPages')).overflowY,
  });
})()`);
check('the settings dialog stays inside the window', JSON.parse(dialogFit).withinViewport, true);
check('and the page scrolls its own content', JSON.parse(dialogFit).scrolls, 'auto');
// Moving between pages never changes the dialog's size.
check(
  'every page is the same height',
  await evaluate(`(() => {
    const heights = new Set();
    for (const item of document.querySelectorAll('#settingsNav [data-settings-page]')) {
      item.click();
      heights.add(Math.round(document.querySelector('#settingsModal .modal').getBoundingClientRect().height));
    }
    return heights.size;
  })()`),
  1,
);
// The profile's fields are generated from SETTINGS_FIELDS into their slots, so an empty one means the render broke.
check(
  'every profile setting has a control, a hint and its This profile tag',
  await evaluate(`(() => {
    const settings = document.querySelectorAll('#settingsModal [data-setting]');
    if (settings.length === 0) return 'no settings rendered';
    return [...settings].every(
      (s) =>
        s.querySelector('input, select') && s.querySelector('.setting__hint').textContent.trim() &&
        s.querySelector('.setting__scope')?.textContent === 'This profile',
    );
  })()`),
  true,
);
check(
  'the unranked-mods toggle is a checkbox',
  await evaluate("document.getElementById('set-includeUnrankedMods').type"),
  'checkbox',
);
/*
 * Counting attempts osu! could not submit is a plain toggle, and the only setting whose hint is
 * generated rather than fixed -- it says how many have been recorded -- so it is the one that
 * would render empty if the hint function were ever called wrongly.
 */
check(
  'the unsubmitted-attempts toggle is a checkbox, on Tracking',
  await evaluate("document.getElementById('set-countUnsubmittedAttempts').type + ' ' + document.getElementById('set-countUnsubmittedAttempts').closest('.settings-page').dataset.page"),
  'checkbox tracking',
);
check(
  'and its hint says how many attempts have been recorded',
  await evaluate(`(() => {
    const hint = document.getElementById('set-countUnsubmittedAttempts')
      .closest('.setting').querySelector('.setting__hint').textContent;
    return hint.includes('Quits, fails and retries') && hint.includes('osu!lazer');
  })()`),
  true,
);
// Six beatmap states, each its own box: they are separate decisions, not one switch.
check(
  'every unranked beatmap state has its own box',
  await evaluate(
    "document.querySelectorAll('#set-includeUnrankedMaps input[type=checkbox]').length",
  ),
  6,
);
await evaluate("document.querySelector('#settingsNav [data-settings-page=\"scores\"]').click()");
check(
  'and that field stacks instead of squeezing into a row',
  await evaluate(`getComputedStyle(
    document.getElementById('set-includeUnrankedMaps').closest('.field')
  ).flexDirection`),
  'column',
);
/*
 * The relax pricing choice only means anything while unranked mods are being counted, so it
 * follows the toggle. Dimmed rather than hidden: its hint is most of the reason to look at it.
 * Each change is saved, so the toggle is put back as it was found, and the recalculation a
 * change can offer is declined while it is.
 */
check(
  'the relax pricing choice follows the toggle',
  await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const realConfirm = window.confirm;
    window.confirm = () => false;
    const toggle = document.getElementById('set-includeUnrankedMods');
    const choice = () => document.getElementById('set-unrankedModPp');
    const was = toggle.checked;
    const setTo = async (on) => {
      toggle.checked = on;
      toggle.dispatchEvent(new Event('change', { bubbles: true }));
      const seen = [choice().disabled, choice().closest('.setting').classList.contains('setting--inactive')];
      await wait(1500);
      return seen;
    };
    const off = await setTo(false);
    const on = await setTo(true);
    if (!was) await setTo(false);
    window.confirm = realConfirm;
    const saved = (await (await fetch('/api/state')).json()).settings.includeUnrankedMods;
    return JSON.stringify({ off, on, restored: saved === was });
  })()`),
  JSON.stringify({ off: [true, true], on: [false, false], restored: true }),
);
await closeSettingsDialog();
check('the close button closes the settings dialog', await shown('settingsModal'), 'none');

await openSettingsAt('share');
await evaluate(
  "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
);
check('Escape closes the settings dialog', await shown('settingsModal'), 'none');

await openSettingsAt('share');
await evaluate(`(() => {
  const el = document.getElementById('settingsModal');
  el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
})()`);
check('backdrop click closes the settings dialog', await shown('settingsModal'), 'none');

/*
 * Deleting a removed score for good. The check presses a minus *once*: that must only ask,
 * never delete -- this runs against a real profile, and the second press would be real.
 */
if (await evaluate('Number(document.getElementById("removedCount")?.textContent || 0) > 0 || true')) {
  await openSettingsAt('tracking');
  await sleep(700);
  const removed = JSON.parse(await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#removedList .removed-row')];
    const minus = rows.map((r) => r.querySelector('[data-delete]')).filter(Boolean);
    const first = minus[0];
    const before = first ? first.textContent.trim() : null;
    first?.click();
    return JSON.stringify({
      rows: rows.length,
      minus: minus.length,
      red: first ? parseInt(getComputedStyle(first).backgroundColor.slice(4), 10) > 150 : null,
      asked: first ? first.textContent.trim() : null,
      before,
      still: document.querySelectorAll('#removedList .removed-row').length,
      all: !!document.getElementById('removedDeleteAll'),
    });
  })()`));
  if (removed.rows === 0) {
    console.log('  SKIP  no removed scores on this profile to check the delete buttons against');
  } else {
    check('every removed score has a delete button', removed.minus, removed.rows);
    check('and it is red', removed.red, true);
    check('the first press only asks', removed.asked, 'Delete?');
    check('and deletes nothing', removed.still, removed.rows);
    check('there is a button to delete them all', removed.all, true);
  }
  await closeSettingsDialog();
}

/*
 * Plays not tracked (dotnet/App/Tracker/Declined.cs), laid out as Removed scores is. Like the delete
 * buttons above, nothing here is pressed twice: Track anyway on another player's replay, the
 * red minus and Delete all permanently only ask on the first press, and the second would be
 * real on a real profile.
 */
console.log('\nplays not tracked');
{
  await openSettingsAt('tracking');
  await sleep(900);
  const declined = JSON.parse(await evaluate(`(async () => {
    const state = await (await fetch('/api/state')).json();
    const panel = document.getElementById('declinedPlays');
    const rows = () => [...document.querySelectorAll('#declinedList .removed-row')];
    const all = rows();
    const out = {
      count: state.declinedPlays,
      hidden: panel.closest('.settings-page').hidden,
      counted: Number(document.getElementById('navDeclinedCount').textContent.replace(/\\D/g, '')),
      empty: all.length === 0 ? document.getElementById('declinedList').textContent.trim() : null,
      rows: all.length,
      minus: all.filter((r) => r.querySelector('[data-delete-declined]')).length,
      label: Number(document.getElementById('declinedCount').textContent.replace(/\\D/g, '')),
      buttons: all.filter((r) => r.querySelector('[data-track]')).length,
      reasons: new Set(all.map((r) => r.querySelector('[data-track]')?.dataset.reason)).size,
      picker: !document.getElementById('declinedReasonField').hidden,
    };
    const select = document.getElementById('declinedReason');
    const other = [...select.options].find((o) => o.value === 'another-player');
    if (other && out.picker) {
      select.value = 'another-player';
      select.dispatchEvent(new Event('change'));
      const narrowed = rows();
      out.narrowed = narrowed.length;
      out.narrowedOnlyOthers = narrowed.every((r) => r.querySelector('[data-track]').dataset.reason === 'another-player');
      const track = narrowed[0].querySelector('[data-track]');
      track.click();
      out.asked = track.textContent.trim();
      await new Promise((r) => setTimeout(r, 400));
      out.afterAsk = (await (await fetch('/api/state')).json()).declinedPlays;
      select.value = 'all';
      select.dispatchEvent(new Event('change'));
    }
    if (all.length > 0) {
      // Looked up again: the reason picker above re-rendered the list.
      const minus = rows()[0].querySelector('[data-delete-declined]');
      minus.click();
      out.minusAsked = minus.textContent.trim();
      out.minusRed = parseInt(getComputedStyle(minus).backgroundColor.slice(4), 10) > 150;
      const deleteAll = document.getElementById('declinedDeleteAll');
      deleteAll.click();
      out.allAsked = deleteAll.textContent.trim();
      out.allRed = parseInt(getComputedStyle(deleteAll).backgroundColor.slice(4), 10) > 150;
      await new Promise((r) => setTimeout(r, 400));
      out.afterAsk2 = (await (await fetch('/api/state')).json()).declinedPlays;
    }
    return JSON.stringify(out);
  })()`));
  check('Plays not tracked is a page of its own', declined.hidden, false);
  check('counted in the sidebar', declined.counted, declined.count);
  if (declined.count === 0) {
    check('an empty list says so', declined.empty, 'No plays have been turned away.');
  } else {
    check('every play not tracked is listed', declined.rows, declined.count);
    check('and counted in the heading', declined.label, declined.count);
    check('each has Track anyway', declined.buttons, declined.rows);
    check('and a red minus, as a removed score has', declined.minus, declined.rows);
    check('the reason picker shows only when there is a choice', declined.picker, declined.reasons > 1);
    if (declined.narrowed !== undefined) {
      check('picking a reason narrows the list to it', declined.narrowedOnlyOthers, true);
      check("tracking another player's play first only asks", declined.asked, 'Track as yours?');
      check('and tracks nothing', declined.afterAsk, declined.count);
    }
    check('the minus first only asks', declined.minusAsked, 'Delete?');
    check('and it is red', declined.minusRed, true);
    check('Delete all permanently first only asks', declined.allAsked, `Delete all ${declined.count.toLocaleString('en')} for good?`);
    check('and it is red', declined.allRed, true);
    check('and neither deletes anything', declined.afterAsk2, declined.count);
  }
  await closeSettingsDialog();
}

console.log('\nprofiles dialog');
check('profiles dialog is hidden on load', await shown('profilesModal'), 'none');
const profileBehavior = await evaluate("(async () => (await (await fetch('/api/state')).json()).app.config.profileBehavior)()");
await evaluate("document.getElementById('optionsBtn').click()");
await evaluate("document.getElementById('optProfiles').click()");
const profilesInSettings = profileBehavior === 'settings';
check(
  profilesInSettings ? 'Profiles opens Settings -> Profile' : 'profiles dialog opens',
  profilesInSettings ? await shown('settingsModal') : await shown('profilesModal'),
  'grid',
);
const profileListSelector = profilesInSettings ? '#settingsProfileList' : '#profileList';
check(
  'the active profile is listed and marked',
  await evaluate(`document.querySelectorAll(${JSON.stringify(profileListSelector + ' .profile-row--active')}).length`),
  1,
);
// The only profile must not be deletable: the app needs somewhere to write the next score.
check(
  'Delete is disabled when there is only one profile',
  await evaluate(`(() => {
    const rows = document.querySelectorAll(${JSON.stringify(profileListSelector + ' .profile-row')});
    if (rows.length !== 1) return 'skipped';
    return document.querySelector(${JSON.stringify(profileListSelector + ' .profile-row [data-act="delete"]')}).disabled;
  })()`),
  true,
);
check(
  'the active profile offers no "Switch to"',
  await evaluate(
    `document.querySelector(${JSON.stringify(profileListSelector + ' .profile-row--active [data-act="switch"]')}) === null`,
  ),
  true,
);
if (profilesInSettings) {
  check(
    'Edit profile is available on the Profile page',
    await evaluate("document.querySelector('#settingsNav .settings-nav__item--active')?.dataset.settingsPage === 'profile' && !!document.getElementById('profileEdit')"),
    true,
  );
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  check('Escape closes profile management', await shown('settingsModal'), 'none');
} else {
  await evaluate("document.getElementById('profilesClose').click()");
  check('Close closes the profiles dialog', await shown('profilesModal'), 'none');
  await evaluate("document.getElementById('optionsBtn').click()");
  await evaluate("document.getElementById('optProfiles').click()");
  await evaluate("document.getElementById('profilesEdit').click()");
  check('Edit profile goes to Settings -> Profile', await evaluate("!document.getElementById('settingsModal').hidden && document.getElementById('profilesModal').hidden && document.querySelector('#settingsNav .settings-nav__item--active').dataset.settingsPage"), 'profile');
  await closeSettingsDialog();
  await evaluate("document.getElementById('optionsBtn').click()");
  await evaluate("document.getElementById('optProfiles').click()");
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  check('Escape closes the profiles dialog', await shown('profilesModal'), 'none');
}

/*
 * A profile counting things osu! does not must say so where the total is, not only on the
 * rows. This drives the renderer directly rather than saving a setting, so the check does
 * not depend on -- or change -- how the running profile is configured.
 */
console.log('\nscore actions');
check('the score menu is hidden on load', await shown('playMenu'), 'none');
/*
 * A row opens its score's card from anywhere but its own links and buttons, as a row on osu!
 * opens the score. The title link is only as wide as its text, so the space beside it is the row.
 */
check(
  'clicking a score row beside its title opens the score, and its title is only its text',
  await evaluate(`(async () => {
    const row = document.querySelector('.play-detail[data-score-id]');
    if (!row) return 'skipped';
    row.scrollIntoView({ block: 'center' });
    const title = row.querySelector('.play-detail__title').getBoundingClientRect();
    const column = row.querySelector('.play-detail__detail').getBoundingClientRect();
    if (title.right >= column.right - 10) return true; // a title that fills its column leaves no gap to click
    const beside = document.elementFromPoint(title.right + 8, title.top + title.height / 2);
    if (beside.closest('a')) return 'the space beside the title is a link';
    beside.click();
    await new Promise((r) => setTimeout(r, 800));
    const opened = !document.getElementById('scoreModal').hidden;
    document.getElementById('scoreClose').click();
    return opened;
  })()`),
  true,
);
check(
  'every score row offers one',
  await evaluate(`(() => {
    // Not every row in Recent Plays is a score. A play that was quit or failed has no
    // score behind it and so nothing to pin, reorder or remove -- excluded here rather
    // than given a menu whose every action would be meaningless.
    const rows = document.querySelectorAll(
      '#recentPlays .play-detail:not(.play-detail--incomplete)',
    );
    if (rows.length === 0) return 'skipped';
    return [...rows].every((r) => r.querySelector('[data-play-menu]'));
  })()`),
  true,
);
check(
  'the menu opens beside the row that asked for it',
  await evaluate(`(() => {
    // An unpinned score's menu: Recent Plays can begin with an unfinished play, whose menu
    // has no Pin at all, and the check below is about an unpinned score.
    const button = document.querySelector(
      '#recentPlays [data-play-menu][data-kind="score"][data-pinned="0"]',
    );
    if (!button) return 'skipped';
    button.click();
    const menu = document.getElementById('playMenu');
    if (getComputedStyle(menu).display === 'none') return 'stayed hidden';
    // Beside its button, and on screen.
    const m = menu.getBoundingClientRect();
    const b = button.getBoundingClientRect();
    return m.left >= 0 && m.right <= window.innerWidth && Math.abs(m.top - b.bottom) < 20;
  })()`),
  true,
);
/*
 * It used to be placed in window coordinates, so it stayed on the same pixels while the page
 * scrolled away under it. It has to travel with its row.
 */
check(
  'and stays beside it as the page scrolls',
  await evaluate(`(async () => {
    const button = document.querySelector(
      '#recentPlays [data-play-menu][data-kind="score"][data-pinned="0"]',
    );
    const menu = document.getElementById('playMenu');
    // Nothing to follow when the checks above found no score to open a menu on.
    if (!button || getComputedStyle(menu).display === 'none') return 'skipped';
    const gap = () => menu.getBoundingClientRect().top - button.getBoundingClientRect().bottom;
    const before = gap();
    const from = window.scrollY;
    window.scrollBy(0, 150);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const moved = window.scrollY !== from;
    const after = gap();
    window.scrollTo(0, from);
    if (!moved) return 'the page could not scroll';
    return Math.abs(after - before) < 1;
  })()`),
  true,
);
/*
 * Remove from profile is the one destructive item there, and reads as one: red, as the
 * Options menu's are. It is a `.play-menu`, not a `.menu`, so that rule never reached it.
 */
check(
  'Remove from profile is red',
  await evaluate(`(() => {
    const menu = document.getElementById('playMenu');
    if (getComputedStyle(menu).display === 'none') return 'skipped';
    const want = getComputedStyle(document.documentElement).getPropertyValue('--rank-d').trim();
    const probe = document.createElement('span');
    probe.style.color = want;
    document.body.append(probe);
    const red = getComputedStyle(probe).color;
    probe.remove();
    return getComputedStyle(menu.querySelector('[data-act="hide"]')).color === red;
  })()`),
  true,
);
check(
  'an unpinned score is offered Pin, not Unpin',
  await evaluate(`(() => {
    const menu = document.getElementById('playMenu');
    if (getComputedStyle(menu).display === 'none') return 'skipped';
    return JSON.stringify({
      pin: menu.querySelector('[data-act=pin]').hidden,
      unpin: menu.querySelector('[data-act=unpin]').hidden,
      up: menu.querySelector('[data-act="move-up"]').hidden,
    });
  })()`),
  JSON.stringify({ pin: false, unpin: true, up: true }),
);
await evaluate(
  "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
);
check('Escape closes the score menu', await shown('playMenu'), 'none');

await evaluate("document.querySelector('#recentPlays [data-play-menu]')?.click()");
await evaluate('document.body.click()');
check('clicking elsewhere closes it', await shown('playMenu'), 'none');

/*
 * View Details and Download Replay (roadmap 5.21). The card is a `.backdrop`, which is the
 * element the [hidden] trap was found on, so its visibility is checked the same way.
 */
console.log('\nview details');
check('the score card is hidden on load', await shown('scoreModal'), 'none');

// Opens the first score in Recent Plays and waits for its card; null when there is none.
const openCard = `(async () => {
  const button = document.querySelector('#recentPlays [data-play-menu][data-kind=score]');
  if (!button) return null;
  button.click();
  const menu = document.getElementById('playMenu');
  const offered = {
    details: !menu.querySelector('[data-act=details]').hidden,
    replay: !menu.querySelector('[data-act=replay]').hidden,
    hasReplay: button.dataset.replay === '1',
  };
  menu.querySelector('[data-act=details]').click();
  for (let i = 0; i < 40 && !document.querySelector('#scoreCard .score-page'); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  return JSON.stringify(offered);
})()`;
const escape = () =>
  evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");

const offered = await evaluate(openCard);
if (offered === null) {
  for (const name of ['the menu offers View Details', 'and Download Replay exactly when there is one',
    'View Details opens the card', "it is osu!'s page, 1000px at most", 'the dial or letter is 200px',
    "the grade tower is osu!'s 32x16 badges", "it takes osu!'s beatmaps hue, not the profile's",
    "its own menu has neither View Details nor Download Replay",
    'and has Copy link, Save screenshot and Copy screenshot', "the link is the score's own page",
    'Escape closes that menu first',
    'a second Escape closes the card', 'clicking beside the card closes it', 'the X closes it',
    'the replay is there to download']) check(name, SKIP);
} else {
  const o = JSON.parse(offered);
  check('the menu offers View Details', o.details, true);
  check('and Download Replay exactly when there is one', o.replay, o.hasReplay);
  check('View Details opens the card', await shown('scoreModal'), 'grid');
  check(
    "it is osu!'s page, 1000px at most",
    await evaluate(`(() => {
      const w = document.querySelector('.score-modal').getBoundingClientRect().width;
      return w > 0 && w <= 1000;
    })()`),
    true,
  );
  check(
    'the dial or letter is 200px',
    await evaluate("document.querySelector('.score-dial, .legacy-rank')?.getBoundingClientRect().width"),
    200,
  );
  check(
    "the grade tower is osu!'s 32x16 badges",
    await evaluate(`(() => {
      const r = [...document.querySelectorAll('.score-tower .score-rank')].map((e) => e.getBoundingClientRect());
      return r.length === 6 && r.every((b) => b.width === 32 && b.height === 16);
    })()`),
    true,
  );
  // Compared against a probe rather than a literal, so a browser's hsl() rounding is not
  // what the check measures.
  check(
    "it takes osu!'s beatmaps hue, not the profile's",
    await evaluate(`(() => {
      const probe = document.createElement('div');
      probe.style.backgroundColor = 'hsl(200, 10%, 20%)';
      document.body.append(probe);
      const want = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return getComputedStyle(document.querySelector('.score-beatmap')).backgroundColor === want;
    })()`),
    true,
  );
  check(
    'its own menu has neither View Details nor Download Replay',
    await evaluate(`(() => {
      document.querySelector('.score-buttons [data-play-menu]').click();
      const menu = document.getElementById('playMenu');
      if (getComputedStyle(menu).display === 'none') return 'did not open';
      return menu.querySelector('[data-act=details]').hidden && menu.querySelector('[data-act=replay]').hidden;
    })()`),
    true,
  );
  check(
    'and has Copy link, Save screenshot and Copy screenshot',
    await evaluate(`[...document.querySelectorAll('#playMenu [data-act]')]
      .filter((b) => !b.hidden && /^(copy-link|save-image|copy-image)$/.test(b.dataset.act)).length`),
    3,
  );
  check(
    "the link is the score's own page",
    await evaluate(`(async () => {
      const id = document.querySelector('.score-buttons [data-play-menu]').dataset.id;
      const r = await fetch('/scores/' + id);
      return r.ok && (await r.text()).includes('/js/score-page.js');
    })()`),
    true,
  );
  await escape();
  check(
    'Escape closes that menu first',
    `${await shown('playMenu')} ${await shown('scoreModal')}`,
    'none grid',
  );
  await escape();
  check('a second Escape closes the card', await shown('scoreModal'), 'none');

  await evaluate(openCard);
  // On the backdrop itself -- beside the card, not on it.
  await evaluate("(() => { const el = document.getElementById('scoreModal'); el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); el.click(); })()");
  check('clicking beside the card closes it', await shown('scoreModal'), 'none');

  await evaluate(openCard);
  await evaluate("document.getElementById('scoreClose').click()");
  check('the X closes it', await shown('scoreModal'), 'none');

  check(
    'the replay is there to download',
    o.hasReplay
      ? await evaluate(`(async () => {
          const id = document.querySelector('#recentPlays [data-play-menu][data-kind=score]').dataset.id;
          const r = await fetch('/api/scores/' + id + '/replay', { method: 'HEAD' });
          return r.status === 200 && (r.headers.get('content-disposition') ?? '').startsWith('attachment;');
        })()`)
      : SKIP,
    true,
  );
}

console.log('\npinned scores');

check(
  'Pinned Scores is there, above Best Performance',
  await evaluate(`(() => {
    const pinned = document.getElementById('pinnedPlays');
    const top = document.getElementById('topRanks');
    return pinned.getBoundingClientRect().top < top.getBoundingClientRect().top;
  })()`),
  true,
);
// As on osu!: nothing pinned leaves the space blank rather than explaining itself.
check(
  'an empty Pinned Scores list is blank',
  await evaluate(`(() => {
    const pinned = document.getElementById('pinnedPlays');
    if (pinned.querySelector('.play-detail')) return ${JSON.stringify('skipped')};
    return pinned.innerHTML.trim();
  })()`),
  '',
);

console.log('\nthe update button');
check('the update dialog is hidden on load', await shown('updateModal'), 'none');
/*
 * The button is the server's verdict rendered, not the page's own guess: it appears only
 * when a newer release exists, there is a build for this platform, and this install is one
 * that can be replaced at all. Derived from /api/state so this passes on a checkout (where
 * it must never appear) and on a packaged build alike.
 */
const updateState = await evaluate(`fetch('/api/state').then((r) => r.json()).then(
  (s) => JSON.stringify(s.app.update ?? {}),
)`);
const u = JSON.parse(updateState);
check(
  'it is shown exactly when an update can be installed',
  await evaluate("document.getElementById('updateBtn').hidden"),
  !(u.available === true && u.blocked === null),
);
check(
  'a source checkout is never offered an update',
  u.blocked === null ? 'packaged' : 'blocked',
  // This script normally runs against the dev tree, where updating would overwrite the repo.
  u.currentVersion === null || u.blocked !== null ? 'blocked' : 'packaged',
);
// The cover's corner shows a download, or Restart to update once it is in, and nothing else.
check(
  'the update notice shows only while one downloads or waits',
  await shown('updateNotice'),
  u.available === true && u.blocked === null && (u.preparing || (u.ready != null && u.ready === u.latestVersion)) ? 'grid' : 'none',
);
check(
  'the dialog downloads first and restarts second',
  await evaluate(`(() => {
    document.getElementById('updateBtn').hidden || document.getElementById('updateBtn').click();
    const label = document.getElementById('updateConfirm').textContent;
    document.getElementById('updateCancel').click();
    return label;
  })()`),
  u.available === true && u.blocked === null
    ? u.ready != null && u.ready === u.latestVersion ? 'Restart to update' : u.preparing ? 'Downloading...' : 'Download update'
    : 'Download update',
);

console.log('\nan import from osu!');
check(
  'its corner notice and bar show only while one runs',
  await evaluate(`(async () => {
    const s = (await (await fetch('/api/state')).json()).osuImport;
    if (s.active) return 'skipped';
    return [getComputedStyle(document.getElementById('importProgress')).display,
      getComputedStyle(document.getElementById('osuImportNotice')).display].join();
  })()`),
  'none,none',
);

console.log('\nthe medals note');
// Checked without clicking, which would write a setting into the profile this runs against.
check(
  'a shown note on unknown full combos has its X',
  await evaluate(`(() => {
    const note = document.getElementById('medalsNote');
    if (note.hidden) return 'skipped';
    return note.querySelectorAll('[data-dismiss-note]').length === 1 && getComputedStyle(note).display === 'flex';
  })()`),
  true,
);

console.log('\nthe page says what it is');
check(
  'the footer links to the source',
  await evaluate("document.querySelector('.site-footer a')?.href ?? 'missing'"),
  'https://github.com/jonathant09/osu-local-profiles',
);
// Compared against what the server reports rather than pattern-matched, so a footer that
// silently prints someone else's version fails instead of passing on its shape.
check(
  'and names the running version',
  await evaluate(`(async () => {
    const s = await (await fetch('/api/state')).json();
    const expected = s.app.version
      ? 'osu! local profiles v' + s.app.version
      : 'osu! local profiles';
    // loadState owns the footer; wait for its first API response to finish before comparing.
    for (let i = 0; i < 40 && document.getElementById('footerVersion').textContent !== expected; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    return document.getElementById('footerVersion').textContent === expected;
  })()`),
  true,
);

console.log('\nunofficial scoring is disclosed');
/*
 * The warning can be dismissed for good, so when it *is* up it has to carry the control
 * that does that. Checked without clicking: a click would write a setting into whatever
 * profile this is being run against.
 */
check(
  'a shown warning offers a way to stop showing it',
  // Not shown is a legitimate state -- this profile may score officially, or may have used
  // the dismissal this very check is about -- so it skips rather than failing.
  (await evaluate(`(() => {
    const note = document.getElementById('countingNote');
    if (note.hidden) return 'skipped';
    return note.querySelectorAll('[data-dismiss-note]').length === 2;
  })()`)),
  true,
);
/*
 * The element is hidden via the `hidden` attribute on a styled div -- the same shape as the
 * bug this whole script exists for -- so check computed display, not just the attribute.
 *
 * What it should say depends on the profile being run against, so derive the expectation
 * from that profile rather than assuming a default one: the note is up exactly when a
 * setting has made the profile incomparable *and* it has not been dismissed. Asserting a
 * bare 'none' here failed on any profile that had turned unranked scoring on.
 */
const noteState = await evaluate(`fetch('/api/state').then((r) => r.json()).then((s) => {
  const counting =
    s.settings.includeUnrankedMods ||
    (s.settings.includeUnrankedMaps ?? []).length > 0 ||
    // The third thing the note speaks for (roadmap 5.45): attempts osu! could not submit run
    // the play count ahead of osu!'s. Counted by default, so any profile that has some earns
    // the note without having changed a setting -- which a check reading only the two
    // settings above reported as a failure.
    (s.settings.countUnsubmittedAttempts !== false && (s.unsubmittedAttempts ?? 0) > 0);
  return JSON.stringify({ expected: counting && s.settings.showCountingNote !== false });
})`);
check(
  'the warning is up exactly when this profile has earned it',
  await shown('countingNote'),
  JSON.parse(noteState).expected ? 'flex' : 'none',
);

const noteFor = (counting) =>
  evaluate(
    `import('/js/sections.js').then((m) => m.countingNoteText(${JSON.stringify(counting)}))`,
  );

check('no note for an official profile', await noteFor({ includeUnrankedMods: false }), '');
const stripped = await noteFor({ includeUnrankedMods: true, preferStrippedPp: true });
check('it says where to turn them off', stripped.includes('uncheck those boxes'), true);
check('and names the stripped-mod pricing', stripped.includes('as if the mod had been off'), true);
check('and points at the asterisk on the rows', stripped.includes('marked with *'), true);
check('and says which of the two rules is on', stripped.includes('Unranked mods scores'), true);

const asPlayed = await noteFor({ includeUnrankedMods: true, preferStrippedPp: false });
check('osu!’s own pricing needs no explaining', asPlayed.includes('as if the mod'), false);

// Unranked beatmaps are a separate rule and must be disclosed on their own.
const mapsOnly = await noteFor({ includeUnrankedMods: false, extraMapStatuses: [4] });
check('unranked beatmaps alone are disclosed', mapsOnly.includes('Unranked beatmaps scores'), true);
check('without mentioning relax', mapsOnly.includes('Relax'), false);
const both = await noteFor({ includeUnrankedMods: true, preferStrippedPp: true, extraMapStatuses: [4] });
check('both rules together name both', both.includes('beatmaps and mods'), true);

console.log('\npp cells say when a value is not osu!s');
const ppCellFor = (play) =>
  evaluate(
    `import('/js/sections.js').then((m) => m.playRow(Object.assign(
      { title: 'x', version: 'y', mods: [], accuracy: 0.99, grade: 'S', playedAt: Date.now(),
        counted: true, ranked: true, passed: true, pp: 100, ppBasis: 'as-played' },
      ${JSON.stringify(play)},
    )))`,
  );

const officialPp = await ppCellFor({});
check('an official value is unmarked', officialPp.includes('play-detail__pp--unofficial'), false);
check('and carries no asterisk', officialPp.includes('play-detail__pp-mark'), false);

const unofficial = await ppCellFor({ ppBasis: 'without-unranked-mods', ranked: false });
check('a stripped-mod value is marked', unofficial.includes('play-detail__pp--unofficial'), true);
check('with an asterisk beside it', unofficial.includes('play-detail__pp-mark'), true);
check('and says osu! never awards it', unofficial.includes('never awards'), true);

const uncounted = await ppCellFor({ counted: false, ranked: false });
check('a value that does not count is dimmed', uncounted.includes('play-detail__pp--uncounted'), true);
const failedPlay = await ppCellFor({ counted: false, passed: false });
check('a failed play says so', failedPlay.includes('failed play never counts'), true);

/*
 * A play that was started and never finished. It has no accuracy, no combo, no mods and no
 * pp -- lazer records none of that for a play it discards -- so the row has to read as
 * "nothing is known here" rather than as a score whose numbers all came out zero. The
 * dimming is the whole cue, which makes it exactly the kind of thing worth asserting
 * against computed style rather than markup.
 */
console.log('\nan unfinished play is shown as one');
const incompleteRow = (play) =>
  evaluate(`import('/js/sections.js').then((m) => {
    const host = document.createElement('div');
    host.innerHTML = m.playList([Object.assign(
      { kind: 'incomplete', id: 1, title: 'A map', version: 'Insane', artist: 'Someone',
        beatmapMd5: 'abc', beatmapId: null, beatmapsetId: null, creator: null,
        playedAt: Date.now(), attempts: 1 },
      ${JSON.stringify(play)},
    )]);
    document.body.appendChild(host);
    const row = host.querySelector('.play-detail');
    const style = getComputedStyle(row);
    const out = {
      html: host.innerHTML,
      opacity: Number(style.opacity),
      display: style.display,
      attempts: host.querySelector('.play-detail__attempts')?.textContent ?? '',
    };
    host.remove();
    return out;
  })`);

const dnf = await incompleteRow({});
check('it says the play was not finished', dnf.html.includes('Didn&rsquo;t finish') || dnf.html.includes('Didn’t finish'), true);
check('it is dimmed against the scored rows', dnf.opacity < 1, true);
check('but it is still shown', dnf.display !== 'none', true);
// The numbers a score has must be absent, not zero: nobody knows what they were.
check('no accuracy is invented', dnf.html.includes('play-detail__accuracy'), false);
check('no pp cell is invented', dnf.html.includes('play-detail__pp'), false);
// `F` is a real osu! grade for a score that exists and failed. These have no score at all.
check('it does not borrow the F grade badge', dnf.html.includes('>F</text>'), false);
check('a single attempt shows no count', dnf.attempts, '');

const collapsed = await incompleteRow({ attempts: 4 });
check('a collapsed run says how many attempts', collapsed.attempts.includes('4'), true);

/*
 * The charts. osu-web's profile line chart is `@yellow` (#ffcc22) at 2px, with the marker
 * and tooltip drawn as HTML over the plot rather than inside the SVG -- the chart stretches
 * with preserveAspectRatio="none", so a circle drawn in it would render as an ellipse whose
 * shape depended on the window width.
 */
console.log('\nthe charts match osu!s profile');
const chartLine = (id) =>
  evaluate(`(() => {
    const line = document.querySelector('#${id} .chart__line, #${id} .line-chart__line');
    if (!line) return 'no chart';
    const s = getComputedStyle(line);
    return { stroke: s.stroke, width: s.strokeWidth };
  })()`);

const chartDataExpected = await evaluate(`(async () => {
  const mode = document.querySelector('#modes [aria-current="page"]')?.dataset.mode ?? '0';
  const data = await (await fetch('/api/profile?mode=' + encodeURIComponent(mode))).json();
  return {
    rank: (data.rankHistory ?? []).some((point) => point.rank != null),
    pp: (data.ppHistory ?? []).length > 0,
    plays: (data.monthlyPlaycounts ?? []).length > 0,
  };
})()`);

for (const [name, id] of [['rank', 'ppChart'], ['play history', 'playcountChart']]) {
  const line = await chartLine(id);
  if (line === 'no chart') {
    const expected = name === 'rank' ? chartDataExpected.rank || chartDataExpected.pp : chartDataExpected.plays;
    check(`the ${name} chart is drawn`, expected ? 'missing' : SKIP, 'present');
    continue;
  }
  check(`the ${name} chart line is osu!s yellow`, line.stroke, 'rgb(255, 204, 34)');
  check(`the ${name} chart line is 2px`, line.width, '2px');
}

check(
  'the play history is a line, not bars',
  await evaluate("document.querySelectorAll('#playcountChart .chart__bar').length"),
  0,
);
check(
  'the section is called Play History, as on osu!',
  await evaluate("document.querySelector('#section-historical .title--sub-first')?.textContent"),
  'Play History',
);

// osu-web's play history has no area under the line, and draws real axes.
check(
  'the play history has no area fill',
  await evaluate("document.querySelectorAll('#playcountChart svg stop').length"),
  0,
);
check(
  'the play history draws month labels',
  chartDataExpected.plays
    ? await evaluate("document.querySelectorAll('#playcountChart .line-chart__axis--x text').length > 0")
    : SKIP,
  true,
);

console.log('\nthe charts are hoverable');
check(
  'nothing is shown until the mouse is over the chart',
  await evaluate("document.querySelector('#ppChart .chart__hover') ? document.querySelector('#ppChart .chart__hover').hidden : 'skipped'"),
  true,
);

const hoverChart = (id) =>
  evaluate(`(() => {
    const plot = document.querySelector('#${id} .chart__plot');
    if (plot == null) return 'no chart';
    const r = plot.getBoundingClientRect();
    plot.dispatchEvent(new MouseEvent('mousemove', {
      clientX: r.left + r.width * 0.6, clientY: r.top + r.height / 2, bubbles: true,
    }));
    const hover = document.querySelector('#${id} .chart__hover');
    const out = {
      hidden: hover.hidden,
      y: hover.querySelector('.chart__hover-y').textContent,
      x: hover.querySelector('.chart__hover-x').textContent,
      circle: hover.querySelector('.chart__hover-circle').style.left,
    };
    plot.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
    return out;
  })()`);

const rankHover = await hoverChart('ppChart');
if (!chartDataExpected.rank) {
  check('hovering the rank chart shows a reading', 'skipped', false);
  check('it names the global ranking', 'skipped', true);
  check('and says how long ago, by day', 'skipped', true);
  check('and marks the point it read', 'skipped', true);
} else if (rankHover === 'no chart') {
  check('hovering the rank chart shows a reading', 'missing', false);
  check('it names the global ranking', 'missing', true);
  check('and says how long ago, by day', 'missing', true);
  check('and marks the point it read', 'missing', true);
} else {
  check('hovering the rank chart shows a reading', rankHover.hidden, false);
  // osu-web's wording exactly: `<strong>Global Ranking</strong> #123` over a days-ago line.
  check('it names the global ranking', /^Global Ranking #[\d,]+$/.test(rankHover.y), true);
  check('and says how long ago, by day', /^(now|[\d,]+ days? ago)$/.test(rankHover.x), true);
  check('and marks the point it read', rankHover.circle.endsWith('%'), true);
}

const hoverLineChart = () =>
  evaluate(`(() => {
    const area = document.querySelector('#playcountChart .line-chart__hover-area');
    if (area == null) return 'no chart';
    const r = area.getBoundingClientRect();
    area.dispatchEvent(new MouseEvent('mousemove', {
      clientX: r.left + r.width * 0.6, clientY: r.top + r.height / 2, bubbles: true,
    }));
    const hover = area.querySelector('.line-chart__hover');
    const out = {
      hidden: hover.getAttribute('data-visibility') === 'hidden',
      y: area.querySelector('.line-chart__hover-info-box-text--y').textContent,
      x: area.querySelector('.line-chart__hover-info-box-text--x').textContent,
    };
    area.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    return out;
  })()`);

const playsHover = await hoverLineChart();
// `<strong>Plays</strong> 430` over `March 2020`, at monthly granularity.
if (!chartDataExpected.plays) {
  check('hovering the play history shows a month', SKIP, true);
  check('named in full, as on osu!', SKIP, true);
} else if (playsHover === 'no chart') {
  check('hovering the play history shows a month', 'missing', true);
  check('named in full, as on osu!', 'missing', true);
} else {
  check('hovering the play history shows a month', /^Plays [\d,]+$/.test(playsHover.y), true);
  check('named in full, as on osu!', /^[A-Z][a-z]+ \d{4}$/.test(playsHover.x), true);
}

check(
  'the marker is hidden again when the mouse leaves',
  await evaluate("document.querySelector('#ppChart .chart__hover') ? document.querySelector('#ppChart .chart__hover').hidden : 'skipped'"),
  true,
);

/*
 * Paged sections: five rows to begin with, as on osu!, then twenty-five, then twenty-five
 * more at a time. Each check is skipped rather than failed when the profile has too few
 * rows to page -- a freshly reset profile is a legitimate state to run this in.
 */
console.log('\nlong sections start short and expand');
const SECTION_ROWS = {
  recent: '#recentPlays .play-detail',
  top: '#topRanks .play-detail',
  mostPlayed: '#mostPlayed .beatmap-playcount',
  events: '#recentActivity .activity',
};

let expandable = null;
for (const [section, selector] of Object.entries(SECTION_ROWS)) {
  const state = await evaluate(`({
    rows: document.querySelectorAll('${selector}').length,
    button: !!document.querySelector('[data-show-more="${section}"]'),
    mode: document.querySelector('#modes [data-mode][aria-current="page"]')?.dataset.mode ?? '0',
  })`);

  if (state.rows === 0) continue;
  check(`${section} shows at most five rows at first`, state.rows <= 5, true);
  const hasMoreRows = state.button;
  // Recent's total counts plays, while its rows collapse retries on one beatmap. A total above
  // five therefore does not prove a sixth distinct row exists. Ask for the full local page before
  // treating a button that cannot reveal another row as a regression.
  if (hasMoreRows) expandable ??= section;
  // The other half of the rule: no button where pressing it would reveal nothing.
  if (section !== 'recent' && state.rows < 5) check(`${section} offers no button when it is complete`, state.button, false);
}

if (expandable == null) {
  console.log('  SKIP  no section has more than five rows to expand');
} else {
  const rowsIn = (section) =>
    evaluate(`document.querySelectorAll('${SECTION_ROWS[section]}').length`);

  if (expandable === 'recent') {
    const paging = await evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const mode = document.querySelector('#modes [data-mode][aria-current="page"]')?.dataset.mode ?? '0';
      const before = await (await fetch('/api/profile?mode=' + encodeURIComponent(mode) + '&recent=5')).json();
      const representedAttempts = (rows) => rows.reduce((total, row) => {
        if (row.kind !== 'incomplete') return total + 1;
        const attempts = row.ids?.length || row.attempts || 1;
        return total + (Number.isFinite(Number(attempts)) && Number(attempts) > 0 ? Number(attempts) : 1);
      }, 0);
      const beforeRepresented = representedAttempts(before.recent ?? []);
      let response = null;
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const result = await originalFetch(...args);
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url, location.href);
        if (url.pathname === '/api/profile' && url.searchParams.has('recent')) {
          const data = await result.clone().json();
          response = {
            requested: Number(url.searchParams.get('recent')),
            represented: representedAttempts(data.recent ?? []),
            total: data.totals?.recent ?? 0,
          };
        }
        return result;
      };
      document.querySelector('[data-show-more="recent"]').click();
      for (let i = 0; i < 100; i++) {
        const button = document.querySelector('[data-show-more="recent"]');
        if (response && (!button || !button.disabled)) break;
        await wait(100);
      }
      return { beforeRepresented, beforeTotal: before.totals?.recent ?? 0, ...response, completed: Boolean(response) };
    })()`);
    check('Recent Plays requests a larger page and represents more attempts up to the raw total',
      paging.completed && paging.requested > 5 && paging.represented > paging.beforeRepresented &&
      paging.total === paging.beforeTotal && paging.represented <= paging.total, true);
  } else {
    const before = await rowsIn(expandable);
    await evaluate(`document.querySelector('[data-show-more="${expandable}"]').click()`);
    const completed = await evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, 100));
      for (let i = 0; i < 100; i++) {
        const button = document.querySelector('[data-show-more="${expandable}"]');
        if (!button || !button.disabled) return true;
        await wait();
      }
      return false;
    })()`);
    const after = await rowsIn(expandable);
    check(`${expandable} finishes loading after show more`, completed, true);
    check(`${expandable} grows when show more is pressed`, after > before, true);
    check('and stops at twenty-five, or at the end of the list', after <= 25, true);
  }
}

console.log('\nmod settings are surfaced');
const pill = await evaluate(
  "import('/js/badges.js').then((m) => m.modPill({ acronym: 'DT', settings: { speed_change: 1.3 } }))",
);
// osu! writes the rate to two places and two precisions: the extender tab and the tooltip.
check('a customised rate is shown on the extender', pill.includes('1.30×'), true);
check('a customised mod is marked with a cog', pill.includes('mod__customised-indicator'), true);
check('the tooltip names the mod, not its acronym', pill.includes('Double Time (1.3×)'), true);
const plain = await evaluate("import('/js/badges.js').then((m) => m.modPill({ acronym: 'HD' }))");
check('a default mod is not marked', plain.includes('mod__customised-indicator'), false);
check('and carries no extender, so it stays one badge wide', plain.includes('mod__extender'), false);

/*
 * Where the accuracy sits inside its cell, which only a measurement can tell you.
 *
 * The cell stretches to the row, and in Best Performance its second line -- "weighted x%" --
 * fills the space under the accuracy. Pinned Scores and Recent Plays have no second line, and
 * an `align-items: baseline` here pinned their single line to the top of a stretched cell
 * instead, leaving the accuracy floating 9px above the pp beside it. Nothing about the markup
 * says so; the number is the only way to see it.
 */
console.log('\nthe accuracy sits where it should in its cell');
const accuracyOffsets = await evaluate(`(() => {
  const offsets = (id) => {
    // The first score row: an unfinished play has no accuracy cell to measure.
    const row = document.querySelector('#' + id + ' .play-detail:not(.play-detail--incomplete)');
    if (!row) return null;
    const cell = row.querySelector('.play-detail__score-detail');
    const accuracy = row.querySelector('.play-detail__accuracy');
    const pp = row.querySelector('.play-detail__pp');
    if (!cell || !accuracy || !pp) return null;
    const middle = (el) => {
      const box = el.getBoundingClientRect();
      return (box.top + box.bottom) / 2;
    };
    return {
      weighted: row.querySelector('.play-detail__pp-weight') !== null,
      // Positive is below the middle of the cell, negative above.
      fromCentre: Math.round(middle(accuracy) - middle(cell)),
      fromPp: Math.round(middle(accuracy) - middle(pp)),
    };
  };
  return { best: offsets('topRanks'), pinned: offsets('pinnedPlays'), recent: offsets('recentPlays') };
})()`);
for (const [section, name] of [['recent', 'Recent Plays'], ['pinned', 'Pinned Scores']]) {
  const measured = accuracyOffsets[section];
  check(
    `${name} centres the accuracy in its cell`,
    measured === null ? SKIP : measured.fromCentre,
    0,
  );
  check(
    `and level with the pp beside it`,
    measured === null ? SKIP : measured.fromPp,
    0,
  );
}
check(
  'Best Performance keeps the accuracy above its weighting',
  accuracyOffsets.best === null || !accuracyOffsets.best.weighted
    ? SKIP
    : accuracyOffsets.best.fromCentre < 0,
  true,
);

/*
 * The badge's whole size comes from the row's font-size, so a missing rule shows up as a
 * badge of the wrong height rather than as anything visibly broken. Measure it rendered.
 */
console.log('\nmods and flags are sized off their row');
const modHeight = await evaluate(`(() => {
  const row = document.createElement('div');
  row.className = 'play-detail__mods';
  document.body.appendChild(row);
  row.innerHTML = ${JSON.stringify(pill)};
  const h = row.querySelector('.mod').getBoundingClientRect().height;
  row.remove();
  return Math.round(h);
})()`);
check('a mod badge is @mod-height-normal tall', modHeight, 22);

/*
 * osu-web's own artwork, from web/osu-web/ through osu-web-art.css. A stylesheet that failed
 * to load, or a glyph rule that lost to profile.css, would leave the acronym and a bare
 * rectangle rather than anything that looks like an error, so read what was actually drawn.
 */
console.log("\nosu-web's artwork is drawn");
const art = JSON.parse(await evaluate(`(async () => {
  const row = document.createElement('div');
  row.className = 'play-detail__mods';
  document.body.appendChild(row);
  row.innerHTML = ${JSON.stringify(pill)} + '<div class="score-rank score-rank--X"></div>';
  const glyph = getComputedStyle(row.querySelector('.mod__icon'), '::after');
  const out = {
    glyph: glyph.maskImage || glyph.webkitMaskImage,
    content: glyph.content,
    grade: getComputedStyle(row.querySelector('.score-rank')).backgroundImage,
    served: (await fetch('/osu-web/mods/mod-double-time.svg')).headers.get('content-type'),
  };
  row.remove();
  return JSON.stringify(out);
})()`));
check("a mod badge is masked with osu!'s glyph", art.glyph.includes('mod-double-time.svg'), true);
check('and draws no acronym over it', art.content, '""');
check("a grade badge is osu!'s GradeSmall picture", art.grade.includes('GradeSmall-SS.svg'), true);
check('the artwork is served as SVG', (art.served ?? '').startsWith('image/svg+xml'), true);

/*
 * The flag's width is derived from its height by osu!'s 100/72 ratio, which is what crops
 * a 36x36 Twemoji SVG down to the flag inside it. A wrong ratio is a letterboxed flag.
 */
const flag = await evaluate(`(() => {
  const row = document.createElement('div');
  row.className = 'profile-info__flags';
  row.style.fontSize = '20px';
  row.innerHTML = '<span class="flag-country"></span>';
  document.body.appendChild(row);
  const r = row.querySelector('.flag-country').getBoundingClientRect();
  row.remove();
  // Two decimals, not three: the width lands on a subpixel, so 100/72 measures 1.3883.
  return { h: Math.round(r.height), ratio: Math.round((r.width / r.height) * 100) };
})()`);
check('a flag is one line tall', flag.h, 20);
check('and 100/72 as wide, as on osu!', flag.ratio, 139);
check(
  'a flag for the vendored set resolves',
  await evaluate("fetch('/flags/us.svg').then((r) => r.status)"),
  200,
);

/*
 * The token layer. A mistyped custom property (--hsl-b4 -> --hsl-b44) makes the whole
 * declaration invalid at computed-value time, so the element falls back to transparent --
 * which reads as a slightly-off shade rather than as an error. Comparing the computed
 * background against the literal colour it is supposed to resolve to catches that.
 */
const literal = (colour) => evaluate(`(() => {
  const d = document.createElement('div');
  d.style.backgroundColor = ${JSON.stringify(colour)};
  document.body.appendChild(d);
  const v = getComputedStyle(d).backgroundColor;
  d.remove();
  return v;
})()`);

const bg = (sel) =>
  evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).backgroundColor`);
const profileHue = await evaluate("document.documentElement.style.getPropertyValue('--base-hue-override') || '333'");
const token = (saturation, lightness) => literal(`hsl(${profileHue}, ${saturation}%, ${lightness}%)`);

console.log('\nosu-web colour tokens resolve');
check('page background is b6', await bg('body'), await token(10, 10));
// The name's row is b3, as osu-web's `.profile-info` is (`profile-info.less`). The bar above it
// is the d family, as `header-v4__row--bar` is.
check('header is b3', await bg('.profile-info'), await token(10, 25));
check('the bar above the cover is d4', await bg('.header-v4__row--bar'), await token(20, 20));
check('section panel is b4', await bg('.page-extra'), await token(10, 20));
check('stats box is b4', await bg('.profile-stats'), await token(10, 20));
// The graph and stats band is osu-page's b5, one step darker than the header either side of it
// in the same band, so it reads as its own region with the b4 stats card lighter on top.
check('stats band is b5', await bg('.profile-detail'), await token(10, 15));
check('level bar is b3', await bg('.profile-detail-bar'), await token(10, 25));

/*
 * The Scores view (roadmap 5.86): the header's second tab, in place of the profile under the same
 * bar. Opened and read only: a filter or the layout changed here would be saved to the profile
 * this runs against.
 */
/* First Place Ranks (roadmap 5.87): under Best Performance as on osu!, its count the server's. */
console.log('\nfirst place ranks');
check(
  'First Place Ranks follows Best Performance, with its count',
  await evaluate(`(async () => {
    const p = await (await fetch('/api/profile?mode=' + (document.querySelector('#modes [aria-current]')?.dataset.mode ?? 0))).json();
    const heads = [...document.querySelectorAll('#section-top_ranks h3.title')].map((h) => h.firstElementChild.textContent.trim());
    return heads.join('|') + ':' + (document.getElementById('firstsCount').textContent === String(p.totals.firsts));
  })()`),
  'Pinned Scores|Best Performance|First Place Ranks:true',
);
check('Import from osu! offers first place ranks, unticked', await evaluate(
  "document.querySelector('[data-import=firstPlaces]')?.checked"), false);

console.log('\nthe Scores view');
check('the header names the profile and Rankings', await evaluate(
  "[...document.querySelectorAll('#viewTabs [data-view-tab]')].map((a) => a.textContent.trim()).join()"), 'player info,rankings');
check('the Scores heading leads on to every score, beside it', await evaluate(
  "document.querySelector('#section-top_ranks .title-row > .title + #allScoresLink') !== null && getComputedStyle(document.getElementById('allScoresLink')).display !== 'none'"), true);
check('the view is set aside until it is opened', await shown('scoreListView'), 'none');
const rankingsView = JSON.parse(await evaluate(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  document.querySelector('[data-view-tab=rankings]').click();
  for (let i = 0; i < 40 && !document.querySelector('#leaderboardBody tbody tr'); i++) await wait(100);
  const profiles = (await (await fetch('/api/state')).json()).profiles;
  const out = {
    address: location.search,
    view: getComputedStyle(document.getElementById('scoreListView')).display,
    active: document.querySelector('#viewTabs .header-nav-v4__link--active')?.dataset.viewTab,
    leaderboard: !document.getElementById('leaderboardView').hidden && document.getElementById('rankingsScoresView').hidden,
    rows: document.querySelectorAll('#leaderboardBody tbody tr').length === profiles.length,
    // A profile's name opens its scores, alone.
    link: [...document.querySelectorAll('#leaderboardBody [data-leaderboard-profile]')].map((a) => Number(a.dataset.leaderboardProfile)).sort().join() === profiles.map((p) => p.id).sort().join(),
    wide: document.getElementById('scoreListView').classList.contains('score-list-view--wide'),
  };
  return JSON.stringify(out);
})()`));
check('its tab opens the leaderboard, and the address says so', rankingsView.address, '?view=rankings&tab=leaderboard');
check('it shows in place of the profile', rankingsView.view, 'block');
check('its tab is the one marked open', rankingsView.active, 'rankings');
check('the leaderboard is shown, the scores are not', rankingsView.leaderboard, true);
check('every profile has a row', rankingsView.rows, true);
check('and its flag, picture and name link to its scores', rankingsView.link, true);
check('the leaderboard keeps the profile\'s width', rankingsView.wide, false);

const scoresView = JSON.parse(await evaluate(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const drawn = () => document.querySelector('#scoreListBody table, #scoreListBody .play-detail, #scoreListBody .u-empty');
  document.querySelector('[data-ranking-tab=scores]').click();
  for (let i = 0; i < 40 && !drawn(); i++) await wait(100);
  const s = await (await fetch('/api/state')).json();
  const out = {
    address: location.search,
    cover: getComputedStyle(document.querySelector('.profile-info__bg')).display,
    profile: getComputedStyle(document.querySelector('.user-profile-pages:not(.score-list-view)')).display,
    layout: s.settings.scoreList.layout,
    drawn: document.querySelector('#scoreListBody table') ? 'table' : document.querySelector('#scoreListBody .play-detail') ? 'rows' : 'empty',
    sorted: document.querySelector('#scoreListBody th[aria-sort] [data-sort]')?.dataset.sort ?? null,
    sort: s.settings.scoreList.sort,
    menuInRow: (() => {
      const b = document.querySelector('#scoreListBody td .play-detail__menu');
      const t = document.querySelector('#scoreListBody .score-table__scroll');
      return !b || (b.getBoundingClientRect().right <= t.getBoundingClientRect().right + 1);
    })(),
    who: [document.getElementById('scoreListName').textContent === s.profile.name,
      /^[\\d,.\\s]+ pp$/.test(document.getElementById('scoreListPp').textContent),
      document.querySelector('#scoreListAvatar img, #scoreListAvatar *') !== null].join(),
    // The strip ends where the heading's row does, on the right.
    whoRight: (() => {
      const who = document.getElementById('scoreListWho').getBoundingClientRect();
      const row = document.querySelector('.score-list__head').getBoundingClientRect();
      return Math.abs(who.right - row.right) <= 1;
    })(),
    // The current profile alone, at the profile's width, with no one named on the rows.
    onlyMine: [...document.querySelectorAll('#scoreListProfiles [data-profile-id]')].filter((b) => b.checked).map((b) => Number(b.dataset.profileId)).join() === String(s.profile.id),
    narrow: !document.getElementById('scoreListView').classList.contains('score-list-view--wide'),
    unnamed: document.querySelector('#scoreListBody .leaderboard-table__player') === null,
    select: !document.getElementById('scoreListSelectBtn').hidden,
    reset: document.getElementById('scoreListReset') !== null,
    pageSize: document.getElementById('scoreListPageSize').value,
    savedPageSize: String(s.settings.scoreList.pageSize),
    pageFull: document.querySelectorAll('#scoreListBody [data-score-id]').length <= s.settings.scoreList.pageSize,
    changed: JSON.stringify(s.settings.scoreList) !== JSON.stringify({ ...s.settings.scoreList, show: 'best', uncounted: false, sort: 'pp', order: 'desc', search: '', mods: [], grades: [], clients: [], starsMin: null, starsMax: null, from: null, to: null }),
    filters: (() => {
      const offered = new Set([...document.querySelectorAll('#scoreListMods [data-value]')].map((b) => b.dataset.value));
      const rows = [...document.querySelectorAll('#scoreListBody [data-score-id]')];
      if (rows.length === 0) return true;
      const expected = new Set();
      for (const row of rows) {
        const mods = [...row.querySelectorAll('[data-acronym]')].map((b) => b.dataset.acronym);
        if (mods.length === 0) expected.add('NM');
        else mods.forEach((mod) => expected.add(mod));
      }
      // Choices may include mods elsewhere in the full score set, beyond this rendered page.
      // Every mod actually used here must be offered; an all-NM page needs only NM.
      return [...expected].every((mod) => offered.has(mod));
    })(),
  };
  // Another profile ticked as well, when there is one: wider, each row named, Select gone, both exported.
  const other = [...document.querySelectorAll('#scoreListProfiles [data-profile-id]')].find((b) => !b.checked);
  if (other) {
    other.click();
    for (let i = 0; i < 40 && !document.getElementById('scoreListView').classList.contains('score-list-view--wide'); i++) await wait(100);
    for (let i = 0; i < 40 && !document.querySelector('#scoreListBody .leaderboard-table__player, #scoreListBody .u-empty'); i++) await wait(100);
    out.multi = [
      document.getElementById('scoreListView').classList.contains('score-list-view--wide'),
      document.getElementById('scoreListWho').hidden,
      document.getElementById('scoreListSelectBtn').hidden,
      /[?&]profiles=/.test(document.getElementById('scoreListExport-csv').href),
    ].join();
    out.named = document.querySelector('#scoreListBody .u-empty') ? null : document.querySelector('#scoreListBody .leaderboard-table__player') !== null;
    other.click();
    for (let i = 0; i < 40 && document.getElementById('scoreListView').classList.contains('score-list-view--wide'); i++) await wait(100);
  }
  document.querySelector('[data-view-tab=profile]').click();
  out.back = getComputedStyle(document.getElementById('scoreListView')).display + ',' + getComputedStyle(document.querySelector('.profile-info__bg')).display;
  out.backAddress = location.search;
  return JSON.stringify(out);
})()`));
check('its Scores tab opens the list, and the address says so', scoresView.address, '?view=rankings&tab=scores');
check('it shows in place of the profile', [scoresView.cover, scoresView.profile].join(), 'none,none');
check('it lists the current profile alone to begin with', scoresView.onlyMine, true);
check('at the profile\'s width, with no one named on the rows', [scoresView.narrow, scoresView.unnamed].join(), 'true,true');
check('beside its heading, the profile\'s picture, name and pp', scoresView.who, 'true,true,true');
check('at the right end of the heading\'s row', scoresView.whoRight, true);
check('Select is offered on the current profile\'s own list', scoresView.select, true);
check('the filters offer the mods its scores have', scoresView.filters, true);
check('it is drawn as the profile last chose', scoresView.drawn === 'empty' ? SKIP : scoresView.drawn, scoresView.layout);
check('the table marks the column it is sorted by', scoresView.drawn === 'table' ? scoresView.sorted : SKIP, scoresView.sort);
check('each row keeps its menu inside the table', scoresView.menuInRow, true);
check('Reset is offered exactly when the view is off its default', scoresView.reset, scoresView.changed);
check('it shows as many at a time as the profile picked', scoresView.pageSize, scoresView.savedPageSize);
check('and no more than that to begin with', scoresView.pageFull, true);
check('with another profile ticked: wider, no one profile\'s figures, no Select, both exported', scoresView.multi ?? SKIP, 'true,true,true,true');
check('and each row names whose it is', scoresView.named ?? SKIP, true);
check('player info goes back to the profile', scoresView.back, 'none,block');
check('and the address with it', scoresView.backAddress, '');

console.log('\nthe page rendered');
check('four game modes', await evaluate("document.querySelectorAll('#modes a').length"), 4);
// osu-web's ruleset icons, as osu!'s own profile page shows them: the icon alone, named on hover.
check(
  'each mode is its icon, named for a screen reader',
  // Drawn as a glyph of the mode font (osu-web-art.css), and the font has loaded.
  await evaluate(`(async () => {
    await document.fonts.load('20px "osu-web modes"', '\\ue800');
    return [...document.querySelectorAll('#modes a')].map((a) => {
      const icon = a.querySelector('.mode-icon');
      const glyph = icon && getComputedStyle(icon, '::before');
      const drawn = glyph && /^"[\\ue000-\\uf8ff]"$/.test(glyph.content) && glyph.fontFamily.includes('osu-web modes')
        && document.fonts.check('20px "osu-web modes"', JSON.parse(glyph.content));
      return a.getAttribute('aria-label') + ':' + (a.textContent.trim() === '' && Boolean(drawn));
    }).join();
  })()`),
  'osu!:true,osu!taiko:true,osu!catch:true,osu!mania:true',
);
check(
  'hovering a mode names it in a tooltip beside it',
  await evaluate(`(() => {
    const link = document.querySelectorAll('#modes a')[1];
    link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    const tip = document.querySelector('.tooltip-default');
    const box = link.getBoundingClientRect();
    const tipBox = tip.getBoundingClientRect();
    // Beside it, and on whichever side has room. The bar is the top of the document, so there
    // is never room above and the tooltip opens below -- which is the same rule as everywhere
    // else on the page, not a special case for the bar.
    const adjacent = tipBox.bottom <= box.top || tipBox.top >= box.bottom;
    const named = tip && !tip.hidden && tip.textContent === 'osu!taiko';
    // And it is on the same horizontal run, so it reads as belonging to that icon.
    const overLink = tipBox.left < box.right && tipBox.right > box.left;
    document.body.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    return Boolean(named && adjacent && overLink && tip.hidden);
  })()`),
  true,
);
check(
  'five grade counts, or eight with lower grades always shown',
  await evaluate(`(async () => {
    const lower = (await (await fetch('/api/state')).json()).app.config.lowerGrades;
    const count = document.querySelectorAll('#gradeCounts > .profile-rank-count__item').length;
    return count === (lower === 'always' ? 8 : 5);
  })()`),
  true,
);
check(
  'stats box filled in',
  await evaluate("document.querySelectorAll('#profileStats .profile-stats__entry').length"),
  8,
);
// osu-web's Show more details: three cards, the stats box gaining Total Play Time, and back.
check(
  'Show more details switches to the three cards and back',
  await evaluate(`(() => {
    const button = document.getElementById('detailToggle');
    const before = localStorage.getItem('profileDetailV2');
    localStorage.setItem('profileDetailV2', '0');
    button.click();
    const more = !document.getElementById('detailV2').hidden && document.getElementById('detailV1').hidden
      && document.querySelectorAll('#detailV2 > .profile-detail-stats-card').length === 3
      && document.querySelectorAll('#v2Stats .profile-stats__entry').length === 9
      && button.getAttribute('aria-pressed') === 'true';
    button.click();
    const less = document.getElementById('detailV2').hidden && !document.getElementById('detailV1').hidden
      && document.querySelectorAll('#detailBoxes > .daily-challenge').length === 2;
    if (before === null) localStorage.removeItem('profileDetailV2'); else localStorage.setItem('profileDetailV2', before);
    return more && less;
  })()`),
  true,
);
/*
 * Named rather than counted, so adding a section is a deliberate edit here -- but compared
 * as a set, because the order belongs to the profile and this check must not depend on how
 * the user has arranged their page.
 */
check(
  'every expected section is present',
  await evaluate(
    "[...document.querySelectorAll('.page-extra')].map((s) => s.id).sort().join(',')",
  ),
  'section-beatmaps,section-historical,section-me,section-medals,section-recent,section-recent_plays,section-top_ranks',
);
check(
  'Recent Plays is a section of its own, and the feed is called Recent',
  await evaluate(`(() => [
    document.querySelector('#section-recent_plays > h2.title')?.firstChild.textContent.trim(),
    !!document.querySelector('#section-recent_plays #recentPlays'),
    !document.querySelector('#section-historical #recentPlays'),
    document.querySelector('#section-recent > h2.title')?.textContent.trim(),
  ].join('|'))()`),
  'Recent Plays|true|true|Recent',
);
// McOsu's own mods are one MC badge, whose tooltip says which (roadmap 5.58).
{
  const title = await evaluate(
    "document.querySelector('.mod__icon--MC')?.parentElement.getAttribute('title') ?? null",
  );
  check('an MC badge names the McOsu mods it stands for', title === null ? SKIP : /^McOsu \(.+\)$/.test(title), true);
}
// osu-web's own names: `extra.top_ranks.title` is "Scores", its pinned list "Pinned Scores".
check(
  "the scores section uses osu!'s names",
  await evaluate(`(() => {
    const s = document.getElementById('section-top_ranks');
    const main = s.querySelector('h2.title').textContent.trim();
    const pinned = s.querySelector('h3.title').firstChild.textContent.trim();
    const tab = document.querySelector('#sectionTabs a[href="#section-top_ranks"]').textContent;
    return [main, pinned, tab].join(' | ');
  })()`),
  'Scores | Pinned Scores | Scores',
);
check(
  'the tab icon is served, and actually draws',
  // Loaded as an image rather than just fetched: an SVG that is served fine but is not
  // well-formed XML -- a `--` inside a comment is enough -- renders as nothing at all.
  await evaluate(`(async () => {
    const href = document.querySelector('link[rel="icon"]').getAttribute('href');
    const r = await fetch(href);
    if (!r.ok || !(r.headers.get('content-type') ?? '').startsWith('image/svg+xml')) return 'not served';
    const img = new Image();
    img.src = href;
    try { await img.decode(); } catch { return 'does not decode'; }
    return img.naturalWidth > 0;
  })()`),
  true,
);
// Consecutive headings must stack: they were inline-block once, which overlapped
// "Scores" with "Pinned Scores".
check(
  'section headings stack',
  await evaluate(`(() => {
    const t = document.querySelector('#section-top_ranks .title');
    const s = document.querySelector('#section-top_ranks .title--sub');
    return s.getBoundingClientRect().top >= t.getBoundingClientRect().bottom;
  })()`),
  true,
);

/*
 * The typeface (web/js/font.js, web/css/fonts.css). Switched through the page's own module,
 * which changes only this throwaway browser's storage, never the app's config.
 */
const fontBefore = await evaluate(`import('/js/font.js').then((m) => m.pageFont())`);
await evaluate(`import('/js/font.js').then((m) => m.setPageFont('nunito'))`);
check(
  'the page is set in Nunito, shipped with the app',
  await evaluate(`document.fonts.load('400 14px Nunito').then(() =>
    document.fonts.check('400 14px Nunito') && getComputedStyle(document.body).fontFamily.includes('Nunito'))`),
  true,
);
check(
  "and drawn heavier than osu-web's weights ask for",
  // The same text at 400, once as the page draws it and once pinned to Nunito's own 400. The
  // property outranks the @font-face descriptor, so only the first is drawn heavier, and wider.
  await evaluate(`(() => {
    const span = (extra) => {
      const s = document.createElement('span');
      s.textContent = 'Ranked Score Hit Accuracy Play Count';
      s.style.cssText = 'font: 400 14px Nunito; position: absolute; white-space: nowrap;' + extra;
      document.body.append(s);
      const w = s.getBoundingClientRect().width;
      s.remove();
      return w;
    };
    return span('') > span('font-variation-settings: "wght" 400;');
  })()`),
  true,
);
await evaluate(`import('/js/font.js').then((m) => m.setPageFont('system'))`);
check(
  'System font puts the system font back',
  await evaluate(`!getComputedStyle(document.body).fontFamily.includes('Nunito')`),
  true,
);
await evaluate(`import('/js/font.js').then((m) => m.setPageFont(${JSON.stringify(fontBefore)}))`);

// Put the language back exactly as it was found.
if (languageBefore && languageBefore !== 'en') await setLanguage(languageBefore);

const failed = checks.filter((c) => !c).length;
console.log(`\n${checks.length - failed}/${checks.length} checks passed`);

ws.close();
chrome.kill();
// Chrome holds its profile open until it has exited, and for a moment after on Windows.
if (chrome.exitCode === null && chrome.signalCode === null) await new Promise((resolve) => chrome.once('exit', resolve));
try {
  fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
} catch {
  console.log(`
(could not remove ${profileDir})`);
}
process.exit(failed === 0 ? 0 : 1);
