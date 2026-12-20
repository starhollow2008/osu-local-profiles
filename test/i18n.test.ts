import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LOCALES, availableLocales, formatMessage, installMessages, knownLocale, listedLocale, matchLocale, t, tOwn } from '../web/js/i18n.js';
import { check, keysFromCs, keysFromJs, localesFromJs, stringsFromHtml } from '../scripts/build-i18n.mjs';

/*
 * The page in every language osu! is offered in.
 *
 * Most of what can go wrong here is silent: a key renamed in one place, a locale file that
 * no longer matches the page, a flag that does not exist. None of it throws, and all of it
 * shows as English text -- or as a raw key -- on somebody else's screen, in a language
 * nobody here reads. So it is pinned.
 */

const root = path.resolve(import.meta.dirname, '..');
const i18nDir = path.join(root, 'web', 'i18n');

const localeFile = (code: string): Record<string, string> =>
  JSON.parse(fs.readFileSync(path.join(i18nDir, `${code}.json`), 'utf8')) as Record<string, string>;

const english = localeFile('en');

/** The app's own list (`I18n` in dotnet/App/I18n.cs), which a stored language is checked against. */
const appI18n = fs.readFileSync(path.join(root, 'dotnet', 'App', 'I18n.cs'), 'utf8');
const LOCALE_CODES = keysOf(/LocaleCodes =\s*\[([\s\S]*?)\];/.exec(appI18n)?.[1] ?? '');
const DEFAULT_LOCALE = /DefaultLocale = "([\w-]+)"/.exec(appI18n)?.[1];

function keysOf(list: string): string[] {
  return [...list.matchAll(/"([\w-]+)"/g)].map((m) => m[1]!);
}

/* ------------------------------------------------------------- the list */

/**
 * The list exists twice -- `dotnet/App/I18n.cs` for the app's validation, `web/js/i18n.js` for
 * the page -- because the page has no build step. This is what stops them drifting.
 */
test('the app and the page offer exactly the same languages, in the same order', () => {
  assert.equal(DEFAULT_LOCALE, 'en');
  assert.deepEqual(
    LOCALES.map((l) => l.code),
    [...LOCALE_CODES],
  );
});

test('every language has a name of its own, an English name and a flag that exists', () => {
  for (const locale of LOCALES) {
    assert.ok(locale.native.length > 0, `${locale.code} has no native name`);
    assert.ok(locale.english.length > 0, `${locale.code} has no English name`);
    assert.ok(
      fs.existsSync(path.join(root, 'web', 'flags', `${locale.flag}.svg`)),
      `${locale.code} points at a flag this app does not ship: ${locale.flag}.svg`,
    );
  }
});

test('the two right-to-left languages say so, and nothing else does', () => {
  const rtl = LOCALES.filter((l) => l.dir === 'rtl').map((l) => l.code);
  assert.deepEqual(rtl, ['ar', 'he']);
});


/**
 * The page draws a line the server does not: `listedLocale` is "one of osu!'s", and
 * `knownLocale` is "one this app can actually show". Offering a language with no file would
 * hand somebody who picked their own language an English page.
 */
test('the page separates a listed language from one it can actually show', () => {
  assert.equal(listedLocale('vi'), true, 'Vietnamese is one of osu!’s locales');
  assert.equal(knownLocale('vi'), false, 'but it has no translation file yet');
  assert.equal(listedLocale('de'), true);
  assert.equal(knownLocale('de'), true);
  assert.equal(listedLocale('xx'), false);
  assert.equal(knownLocale('xx'), false);

  const offered = availableLocales().map((l) => l.code);
  assert.ok(offered.includes('en'), 'English is always offered');
  assert.equal(offered[0], 'en', 'and is first');
  assert.ok(!offered.includes('vi'), 'an untranslated language is not in the picker');
  assert.ok(offered.length < LOCALES.length, 'the picker is the shorter list, for now');
});

test('a browser’s language is matched exactly, then by its base', () => {
  assert.equal(matchLocale(['pt-BR', 'en']), 'pt-br');
  assert.equal(matchLocale(['en-US']), 'en');
  assert.equal(matchLocale(['zh-TW', 'zh']), 'zh-tw');
  assert.equal(matchLocale(['kl-GL']), null, 'Greenlandic is not offered, and saying so is right');
  assert.equal(matchLocale(undefined), null);
  // Only a language that can actually be shown is ever suggested. `vi` is one of osu!'s
  // locales and has no file, so a Vietnamese browser is offered nothing rather than a
  // language that would render in English.
  assert.equal(matchLocale(['vi-VN']), null);
});

/**
 * `done` is hand-set and decides what the picker offers, so it can lie in either direction.
 * `check()` compares it with the files on disk; this pins that the comparison is real.
 */
test('the picker’s list and the files on disk are the same set', () => {
  const marked = localesFromJs()
    .filter(([, done]) => done)
    .map(([code]) => code)
    .sort();
  const files = fs
    .readdirSync(i18nDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => path.basename(f, '.json'))
    .sort();
  assert.deepEqual(marked, files);
  assert.deepEqual(
    availableLocales().map((l) => l.code).sort(),
    files,
    'availableLocales() is that same set, in LOCALES order',
  );
});

/* --------------------------------------------------------------- strings */

test('a placeholder is filled, and one the code does not pass is left to be seen', () => {
  assert.equal(formatMessage('{count} folders', { count: 3 }), '3 folders');
  assert.equal(formatMessage('{a} and {b}', { a: 'x', b: 'y' }), 'x and y');
  // A translator who typed the wrong name sees the name, not "undefined".
  assert.equal(formatMessage('{cnt} folders', { count: 3 }), '{cnt} folders');
  assert.equal(formatMessage('no placeholders', { count: 3 }), 'no placeholders');
});

/**
 * The page carries the English too, so it reads correctly before any script runs. That only
 * holds while the two say the same thing.
 */
test('en.json and the page agree, and nothing asks for a key that does not exist', () => {
  assert.deepEqual(check(), []);
});

test('the linked osu! name and ID stay together on one line in every translation', () => {
  for (const file of fs.readdirSync(i18nDir).filter((f) => f.endsWith('.json'))) {
    const strings = localeFile(path.basename(file, '.json'));
    const linked = strings['identity.linkedTo'];
    assert.ok(linked, `${file} has the linked-account label`);
    assert.match(linked, /\(ID: \{id\}\)/, `${file} labels the identifier as an ID`);
    assert.doesNotMatch(linked, /<br\s*\/?\s*>/i, `${file} does not push the ID onto another line`);
  }
});

test('the markers are read the way the page reads them', () => {
  const found = stringsFromHtml(
    '<h3 id="t" data-i18n="a.title">Hello &amp; welcome</h3>' +
      '<p data-i18n-html="a.body">Press <b>Skip</b></p>' +
      '<button title="Quit it" data-i18n-attr="title:a.quit">x</button>',
  );
  // data-i18n becomes textContent, so entities are resolved...
  assert.equal(found.get('a.title'), 'Hello & welcome');
  // ...and data-i18n-html becomes innerHTML, where the markup is the point.
  assert.equal(found.get('a.body'), 'Press <b>Skip</b>');
  assert.equal(found.get('a.quit'), 'Quit it');
});

test('only a literal key is collected, because only a literal one can be checked', () => {
  assert.deepEqual(keysFromJs("t('folders.rescan'); t('lang.change', { n: 1 });"), [
    'folders.rescan',
    'lang.change',
  ]);
  // A key built at runtime would pass this check and fail on somebody's screen, so the page
  // does not build any -- and this is the line that would notice if it started.
  assert.deepEqual(keysFromJs('t(key); t(`a.${b}`);'), []);
  // The export's own words, in the app's C#.
  assert.deepEqual(keysFromCs('T("export.silver"); T( "status.ranked" ); T(key); T($"a.{b}");'), ['export.silver', 'status.ranked']);
});

/* ---------------------------------------------------------- translations */

/**
 * The app has one name (AGENTS.md, roadmap 5.18). A translation may translate the sentence
 * around it, never the name itself -- and never reintroduce the one that was scrubbed.
 */
test('every language keeps the app’s own name', () => {
  for (const code of LOCALE_CODES) {
    const file = path.join(i18nDir, `${code}.json`);
    if (!fs.existsSync(file)) continue;
    const strings = localeFile(code);
    for (const key of ['welcomeTitle', 'quitBtn.title']) {
      if (!(key in strings)) continue;
      assert.match(
        strings[key]!,
        /osu! local profiles/,
        `${code}.json translated the app's name in "${key}"`,
      );
    }
  }
});

/**
 * A translation may be incomplete -- a missing key falls back to English, which is the whole
 * design. What it may not do is be *empty*, which renders as a blank label rather than as
 * readable English.
 */
test('no translation holds an empty string where English has text', () => {
  for (const file of fs.readdirSync(i18nDir).filter((f) => f.endsWith('.json'))) {
    const strings = localeFile(path.basename(file, '.json'));
    for (const [key, value] of Object.entries(strings)) {
      assert.equal(typeof value, 'string', `${file}: "${key}" is not a string`);
      if (english[key]) {
        assert.notEqual(value.trim(), '', `${file}: "${key}" is empty, so it would render blank`);
      }
    }
  }
});

/**
 * A translated string may only carry the placeholders its English does. An invented one
 * renders as literal braces; a dropped one loses the number it was meant to show.
 */
test('a translation carries the same placeholders as its English', () => {
  const placeholders = (s: string): string[] => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
  for (const file of fs.readdirSync(i18nDir).filter((f) => f.endsWith('.json') && f !== 'en.json')) {
    const strings = localeFile(path.basename(file, '.json'));
    for (const [key, value] of Object.entries(strings)) {
      const source = english[key];
      if (source === undefined) continue; // `check()` reports an unknown key already
      assert.deepEqual(
        placeholders(value),
        placeholders(source),
        `${file}: "${key}" does not use the same placeholders as English`,
      );
    }
  }
});

test('non-English locales omit strings identical to English', () => {
  for (const file of fs.readdirSync(i18nDir).filter((f) => f.endsWith('.json') && f !== 'en.json')) {
    const strings = localeFile(path.basename(file, '.json'));
    const redundant = Object.entries(strings)
      .filter(([key, value]) => english[key] === value)
      .map(([key]) => key);
    assert.deepEqual(redundant, [], `${file} repeats English entries: ${redundant.join(', ')}`);
  }
});

test('missing locale strings fall back to English at runtime', () => {
  const tOwnKeys = new Set(
    [...fs.readdirSync(path.join(root, 'web', 'js')).filter((file) => file.endsWith('.js'))]
      .flatMap((file) => [...fs.readFileSync(path.join(root, 'web', 'js', file), 'utf8').matchAll(/\btOwn\(\s*'([\w.-]+)'/g)])
      .map((match) => match[1]!),
  );

  for (const file of fs.readdirSync(i18nDir).filter((f) => f.endsWith('.json') && f !== 'en.json')) {
    const code = path.basename(file, '.json');
    const strings = localeFile(code);
    installMessages(strings, english, code);
    for (const [key, value] of Object.entries(strings)) {
      assert.equal(t(key), value, `${file}: runtime did not use its translation for "${key}"`);
    }
    for (const [key, value] of Object.entries(english)) {
      if (key in strings) continue;
      assert.equal(t(key), value, `${file}: runtime did not fall back for "${key}"`);
    }
    for (const key of tOwnKeys) {
      if (key in strings) {
        assert.notEqual(strings[key], english[key], `${file}: tOwn("${key}") is an English duplicate`);
        assert.equal(tOwn(key), strings[key], `${file}: tOwn("${key}") did not use its translation`);
      } else {
        assert.equal(tOwn(key), null, `${file}: tOwn("${key}") must not fall back`);
      }
    }
  }
});

test('every language the picker offers is one the app can actually serve', () => {
  for (const locale of LOCALES) {
    if (locale.code === DEFAULT_LOCALE) continue;
    const file = path.join(i18nDir, `${locale.code}.json`);
    // Not having a file is allowed -- it falls back to English. Having one that is not JSON
    // is not: the page would fetch it, fail to parse it, and silently show English forever.
    if (!fs.existsSync(file)) continue;
    assert.doesNotThrow(() => localeFile(locale.code), `${locale.code}.json is not valid JSON`);
  }
});
