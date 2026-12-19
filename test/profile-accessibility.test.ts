import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// The Profiles list as main.js draws and handles it, run on its own with the page's helpers stubbed.
const root = path.resolve(import.meta.dirname, '..');
const main = fs.readFileSync(path.join(root, 'web/js/main.js'), 'utf8').replace(/\r\n/g, '\n');
const start = main.indexOf("/** A row's up and down arrows");
const end = main.indexOf('async function profileAction(payload)', start);
const clickStart = main.indexOf('async function handleProfileListClick(e, list)');
const clickEnd = main.indexOf('\n}\n', clickStart) + 3;
assert.ok(start >= 0 && end > start && clickStart > end && clickEnd > clickStart, 'the Profiles list code is where it was');
const code = main.slice(start, end) + main.slice(clickStart, clickEnd);
const rowsOf = (html: string) => html.split(/<div class="profile-row(?=[ "])/).slice(1);

function profilesList() {
  const lists = { profileList: { innerHTML: '' }, settingsProfileList: { innerHTML: '' } };
  const actions: any[] = [];
  const context: any = {
    profiles: [
      { id: 1, name: 'Tangy', scoreCount: 3, trackingSince: 0, active: true },
      { id: 2, name: 'Left hand', scoreCount: 1, trackingSince: 0, active: false },
    ],
    $: (id: keyof typeof lists) => lists[id],
    t: (key: string, vars?: Record<string, unknown>) => (key === 'profiles.switchTo' ? 'Switch to' : key + (vars ? JSON.stringify(vars) : '')),
    fmt: String,
    escapeHtml: (s: string) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
    currentLocale: () => 'en',
    CHEVRON_UP_PATH: '',
    CHEVRON_FLIP: '',
    profileAction: async (payload: any) => { actions.push(payload); return {}; },
    toast() {},
    loadState: async () => {},
    loadProfile: async () => {},
    renderProfileEdit() {},
    profileHint() {},
    confirm: () => true,
  };
  vm.runInNewContext(code, context);
  const click = (target: { act?: string; id?: number; disabled?: boolean } | null) =>
    context.handleProfileListClick({ target: { closest: (selector: string) => (selector === '[data-act]' && target?.act ? { dataset: { act: target.act, id: String(target.id) }, disabled: !!target.disabled } : null) } }, {});
  return { context, lists, actions, click };
}

test('the current profile is marked as current and offers no switch', () => {
  const p = profilesList();
  p.context.renderProfiles();
  const rows = rowsOf(p.lists.profileList.innerHTML);
  assert.equal(rows.length, 2);
  assert.match(rows[0]!, /^ profile-row--active" aria-current="true"/);
  assert.doesNotMatch(rows[0]!, /data-act="switch"/);
  assert.equal(p.lists.settingsProfileList.innerHTML, p.lists.profileList.innerHTML);
});

test('another profile is switched to with its name, a button that says so', () => {
  const p = profilesList();
  p.context.renderProfiles();
  const other = rowsOf(p.lists.profileList.innerHTML)[1]!;
  assert.match(other, /<button type="button" class="profile-row__name" data-act="switch" data-id="2" aria-label="Switch to: Left hand">Left hand/);
  assert.doesNotMatch(other, /tabindex/);
});

test('only a button acts: the name switches, the row around it does nothing', async () => {
  const p = profilesList();
  await p.click(null);
  assert.deepEqual(p.actions, []);
  await p.click({ act: 'switch', id: 1 });
  assert.deepEqual(p.actions, [], 'the current profile is not switched to again');
  await p.click({ act: 'switch', id: 2, disabled: true });
  assert.deepEqual(p.actions, []);
  await p.click({ act: 'switch', id: 2 });
  assert.deepEqual(JSON.parse(JSON.stringify(p.actions)), [{ action: 'switch', id: 2 }]);
});
