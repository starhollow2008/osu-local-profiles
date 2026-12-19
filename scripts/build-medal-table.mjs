/**
 * Rebuild `dotnet/App/Calc/medal-definitions.json` from osu!'s own achievement list.
 *
 *   node scripts/build-medal-table.mjs [username-or-id]
 *
 * osu! publishes every medal's name, description and icon in the payload it renders a
 * profile page from -- the same `data-initial-data` attribute `dotnet/App/Clients/OsuWeb.cs`
 * reads. Taking the definitions from there rather than typing them out is the difference
 * between medals that say what osu! says and medals that say what someone remembered.
 *
 * Only the "Skill & Dedication" group is kept, and only the families this app can actually
 * decide from local scores. Notably, what exists is **not the same in every mode**:
 *
 * - Combo and play-count medals exist for osu!standard only.
 * - The other three modes have hit-count medals in their place.
 * - Star pass/FC medals run 1..10 for osu!standard and 1..8 elsewhere.
 *
 * The thresholds are parsed out of osu!'s own slugs (`osu-combo-500`, `taiko-hits-30000`,
 * `mania-skill-fc-8`), so they cannot drift from the names beside them.
 *
 * One request, run by hand, exactly like `npm run rank:refresh`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serializeMedalTable } from './medal-table-json.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dotnet', 'App', 'Calc', 'medal-definitions.json');

/** Any public profile carries the whole medal list; whose it is does not matter. */
const who = process.argv[2] ?? 'peppy';

/** osu!'s `ordering` within the Skill & Dedication group, which is how it groups families. */
const FAMILY_ORDERING = { combo: 0, plays: 1, hits: 3, pass: 4, fc: 5 };

/** osu!'s mode names, in ruleset id order. `fruits` is what the API calls osu!catch. */
const MODES = ['osu', 'taiko', 'fruits', 'mania'];

/** The four rank medals, which belong to no single mode. Ordered easiest to hardest. */
const RANK_MEDALS = [
  ['I Can See The Top', 50_000],
  ['The Gradual Rise', 10_000],
  ['Scaling Up', 5_000],
  ['Approaching The Summit', 1_000],
];

const response = await fetch(`https://osu.ppy.sh/users/${encodeURIComponent(who)}`, {
  headers: { accept: 'text/html', 'user-agent': 'osu-local-profiles medal table builder' },
});
if (!response.ok) throw new Error(`osu.ppy.sh answered ${response.status}`);

const match = /data-initial-data="([^"]*)"/.exec(await response.text());
if (!match) throw new Error('the profile page was not in the expected shape');

const payload = JSON.parse(
  match[1]
    .replaceAll('&quot;', '"')
    .replaceAll('&#039;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&'),
);

const skill = payload.achievements.filter((a) => a.grouping === 'Skill & Dedication');
console.log(`${payload.achievements.length} medals, ${skill.length} of them Skill & Dedication`);

/** The number at the end of a slug: the combo, the play count, or the star level. */
const thresholdOf = (slug) => Number(/(\d+)$/.exec(slug)?.[1] ?? 0);

const describe = (a, threshold) => ({
  slug: a.slug,
  name: a.name,
  description: a.description,
  icon: a.icon_url,
  threshold,
});

const table = {
  builtAt: new Date().toISOString().slice(0, 10),
  source: 'osu.ppy.sh profile page achievements payload',
  rank: RANK_MEDALS.map(([name, threshold]) => {
    const medal = skill.find((a) => a.name === name);
    if (!medal) throw new Error(`osu! no longer has a medal called "${name}"`);
    return describe(medal, threshold);
  }),
  modes: {},
};

for (const [id, mode] of MODES.entries()) {
  const family = {};
  for (const [name, ordering] of Object.entries(FAMILY_ORDERING)) {
    const items = skill
      .filter((a) => a.mode === mode && a.ordering === ordering)
      .map((a) => describe(a, thresholdOf(a.slug)))
      .sort((a, b) => a.threshold - b.threshold);
    // Families a mode simply does not have are left out rather than stored empty.
    if (items.length > 0) family[name] = items;
  }
  table.modes[id] = family;
  console.log(
    `  mode ${id} (${mode}): ` +
      Object.entries(family).map(([k, v]) => `${k} x${v.length}`).join(', '),
  );
}

/*
 * Mod Introduction: one medal per mod for passing a map with only that mod, and two
 * lazer-only medals for any Conversion or any Fun mod. The rules are osu!'s own, from
 * ppy/osu-queue-score-statistics (`ModIntroductionMedalAwarder`,
 * `LazerModIntroductionMedalAwarder`); which mod each medal is for is keyed here by slug,
 * because the achievement list says it only in prose. A slug osu! no longer has fails the
 * build rather than silently dropping a medal.
 */
const INTRO_RULES = {
  'all-intro-suddendeath': { mod: 'SD' },
  'all-intro-perfect': { mod: 'PF' },
  'all-intro-hardrock': { mod: 'HR' },
  'all-intro-doubletime': { mod: 'DT' },
  'all-intro-nightcore': { mod: 'NC' },
  'all-intro-hidden': { mod: 'HD' },
  'all-intro-flashlight': { mod: 'FL' },
  'all-intro-easy': { mod: 'EZ' },
  'all-intro-nofail': { mod: 'NF' },
  'all-intro-halftime': { mod: 'HT' },
  // osu!standard's own Spun Out (`OsuModSpunOut` in the awarder); no other ruleset has it.
  'all-intro-spunout': { mod: 'SO', ruleset: 0 },
  'all-intro-conversion': { type: 'Conversion' },
  'all-intro-fun': { type: 'Fun' },
};

const intro = payload.achievements.filter((a) => a.grouping === 'Mod Introduction');
for (const slug of Object.keys(INTRO_RULES)) {
  if (!intro.some((a) => a.slug === slug)) throw new Error(`osu! no longer has the medal ${slug}`);
}
// osu!'s own order within the group, which is the order of its list.
table.intro = intro
  .filter((a) => INTRO_RULES[a.slug])
  .map((a) => ({ ...describe(a, 0), rule: INTRO_RULES[a.slug] }));
const unknown = intro.filter((a) => !INTRO_RULES[a.slug]).map((a) => a.slug);
if (unknown.length) console.warn(`  NOTE: Mod Introduction medals with no rule here: ${unknown.join(', ')}`);
console.log(`  mod introduction: ${table.intro.length} medals`);

/*
 * What the rules need to know about mods, per ruleset, from osu-web's `database/mods.json`
 * (generated from ppy/osu itself): which count as Conversion and as Fun, and which a
 * "this mod only" medal ignores -- System mods and Classic (`IsPermittedInNoModContext`),
 * and which bar a star medal: Difficulty Reduction and Automation (`IsDifficultyReductionMod`).
 * Per ruleset because osu! types them per ruleset: the mania key mods are Conversion, and
 * osu!standard has Touch Device where the others do not.
 */
const mods = await (await fetch('https://raw.githubusercontent.com/ppy/osu-web/master/database/mods.json')).json();
table.modTypes = {};
for (const ruleset of mods) {
  const of = (type) => ruleset.Mods.filter((m) => m.Type === type).map((m) => m.Acronym);
  table.modTypes[ruleset.RulesetID] = {
    conversion: of('Conversion'),
    fun: of('Fun'),
    ignoredAlone: [...new Set(['CL', ...of('System')])],
    reduction: [...of('DifficultyReduction'), ...of('Automation')],
  };
}

fs.writeFileSync(out, serializeMedalTable(table));
console.log(`\nwrote ${path.relative(root, out)}`);
