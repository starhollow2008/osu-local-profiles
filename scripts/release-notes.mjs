/**
 * The body of a GitHub release: a few lines on what changed, a link to the full CHANGELOG entry,
 * and which download is which.
 *
 *   node scripts/release-notes.mjs 1.10.0 > notes.md
 *
 * Used by .github/workflows/release.yml when it creates a release. A release that already
 * exists keeps the notes it was given; the workflow only attaches the builds to it.
 *
 * Kept short on purpose: GitHub puts the downloads *under* the notes, so a whole CHANGELOG
 * section there meant scrolling past it to reach them. The detail is one link away.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CHANGELOG_URL = 'https://github.com/jonathant09/osu-local-profiles/blob/main/CHANGELOG.md';

/** How many changes a release lists before pointing at the CHANGELOG for the rest. */
export const MAX_HIGHLIGHTS = 8;

/** Past this, a headline is cut at a word and ended with an ellipsis. */
const MAX_HEADLINE = 110;

/**
 * Subheadings that say what kind of change follows rather than what changed. Their entries are
 * listed instead, marked with it: "Sharing the live page on your network" alone reads as a
 * feature that arrived, not one that went.
 */
const GENERIC_HEADINGS = new Set(['fixed', 'removed']);
/** Subheadings of changes for people building the app, not using it. */
const CONTRIBUTOR_HEADINGS = new Set(['development', 'for contributors']);

/**
 * Written on a line of its own in a version's CHANGELOG section, it marks a release everyone
 * should have -- a fix for lost or wrong data, say. An install missing one says so more loudly
 * than the Update button (roadmap 5.66). Invisible where GitHub renders the CHANGELOG.
 */
export const IMPORTANT_MARK = '<!-- important -->';

/**
 * Written on a line of its own in a version's CHANGELOG section, it puts the whole of each entry
 * on the release page and in the app's patch notes, not only its lead: for a release whose few
 * entries all say something a player should read (1.33.0, the move to C#).
 */
export const IN_FULL_MARK = '<!-- in full -->';

/** Whether a version's section carries `IN_FULL_MARK`. */
export function isInFull(changelog, version) {
  return (sectionLines(changelog, version) ?? []).some((l) => l.trim() === IN_FULL_MARK);
}

/**
 * Past this, every version of the app cuts a patch-notes line short (MAX_LINE in
 * dotnet/App/Update/Notes.cs), the ones already installed included.
 */
export const MAX_NOTE_LINE = 200;

/**
 * A section's entries in full, as plain lines the app's patch notes and older installs can show:
 * links and emphasis left as their text, and each entry's sentences joined into lines of at most
 * `MAX_NOTE_LINE`, its lead first.
 */
export function fullLines(section) {
  const out = [];
  for (const entry of entries(section)) {
    const plain = entry
      .replace(/\s+/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\*\*|(?<!\w)\*(?!\s)|(?<!\s)\*(?!\w)/g, '')
      .trim();
    let line = '';
    for (const sentence of plain.split(/(?<=[.!?])\s+(?=[A-Z0-9("`])/)) {
      if (line && line.length + 1 + sentence.length > MAX_NOTE_LINE) {
        out.push(line);
        line = sentence;
      } else {
        line = line ? `${line} ${sentence}` : sentence;
      }
    }
    if (line) out.push(line);
  }
  return out;
}

/** A version's lines, marks included: under `## <version>`, up to the next heading. */
function sectionLines(changelog, version) {
  const lines = changelog.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => l.trim() === `## ${version}`);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  return end < 0 ? rest : rest.slice(0, end);
}

/** The text under `## <version>` in CHANGELOG.md, up to the next version's heading. */
export function changelogSection(changelog, version) {
  const lines = sectionLines(changelog, version);
  if (lines === null) return null;
  return lines.filter((l) => l.trim() !== IMPORTANT_MARK && l.trim() !== IN_FULL_MARK).join('\n').trim();
}

/** Whether a version's section carries `IMPORTANT_MARK`. */
export function isImportant(changelog, version) {
  return (sectionLines(changelog, version) ?? []).some((l) => l.trim() === IMPORTANT_MARK);
}

/** Every version with a section, newest first, as the CHANGELOG lists them. */
export function changelogVersions(changelog) {
  return [...changelog.replace(/\r\n/g, '\n').matchAll(/^## (\d+\.\d+\.\d+(?:-[\w.]+)?)\s*$/gm)].map((m) => m[1]);
}

/** The archives the packager names, one per platform the workflow builds on. */
export const assetsFor = (version) => ({
  windows: `osu-local-profiles-${version}-win-x64.zip`,
  macos: `osu-local-profiles-${version}-osx-arm64.zip`,
  macosIntel: `osu-local-profiles-${version}-osx-x64.zip`,
  linux: `osu-local-profiles-${version}-linux-x64.zip`,
});

/** Which system each archive is for, in the order the notes list them. */
const PLATFORMS = [
  ['win-x64', 'Windows'],
  ['osx-arm64', 'macOS Apple silicon'],
  ['osx-x64', 'macOS Intel'],
  ['linux-x64', 'Linux'],
];

/** Past this, a release's opening paragraph is left to the CHANGELOG. */
const MAX_INTRO = 200;

function cut(text) {
  if (text.length <= MAX_HEADLINE) return text;
  const at = text.lastIndexOf(' ', MAX_HEADLINE);
  return `${text.slice(0, at > 0 ? at : MAX_HEADLINE).replace(/[,:;(-]+$/, '')}...`;
}

/** A GitHub user, linked (`[@name](https://github.com/name)`) or not (`@name`). */
const MENTION = String.raw`(?:\[@[\w-]+\]\(https:\/\/github\.com\/[\w-]+\)|@[\w-]+)`;

/**
 * A credit closing an entry: `Thanks to [@name](https://github.com/name).`, or several joined
 * with commas and "and". Linked in the CHANGELOG, where GitHub does not link a bare mention.
 */
const CREDIT = new RegExp(String.raw`\s*Thanks to (${MENTION}(?:(?:, and |, | and )${MENTION})*)\.?$`);

/** The people a credit names, as a release page mentions them: plain `@name`s. */
function thanks(names) {
  return `Thanks to ${listed(names)}.`;
}

/** An issue, linked as the CHANGELOG writes it: `[#4](https://github.com/<repo>/issues/4)`. */
const ISSUE = String.raw`\[#\d+\]\(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+\)`;

/** A pull request or an issue, linked: `[#17](https://github.com/<repo>/pull/17)`. */
const CHANGE = String.raw`\[#\d+\]\(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/\d+\)`;

/**
 * A contribution closing an entry: `By [@name](https://github.com/name) in [#17](<pull link>).`,
 * people and pull requests each joined with commas and "and", or `By [@name](...).` for one that
 * came in no pull request. The release page ends the line with it as `by @name in #17`.
 */
const BY = new RegExp(
  String.raw`\s*[Bb]y (${MENTION}(?:(?:, and |, | and )${MENTION})*)(?: in (${CHANGE}(?:(?:, and |, | and )${CHANGE})*))?\.?$`,
);

/** Names or numbers as a sentence lists them: `a`, `a and b`, `a, b and c`. */
function listed(items) {
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items[0];
}

/**
 * The issues an entry came from, just before its credit: `Reported in [#4](...).`, or several
 * joined with commas and "and".
 */
const REPORTED = new RegExp(String.raw`\s*Reported in (${ISSUE}(?:(?:, and |, | and )${ISSUE})*)\.?$`);

/**
 * One line for a CHANGELOG entry: its bold lead where that says what changed, otherwise its
 * first sentence. A short bold lead is only a name (`**View Details**, from the menu...`), and
 * the sentence around it is what says anything. A credit at the entry's end is kept on the
 * line, uncut, so the release page and the app's patch notes carry it too, and so are the
 * issues it names, as `(#4)`: GitHub links that on a release page by itself, and the app links
 * it in its patch notes.
 */
export function headline(entry) {
  const whole = entry.replace(/\s+/g, ' ').trim();
  const by = BY.exec(whole);
  if (by) {
    const line = headline(whole.slice(0, by.index)).replace(/(?<!\.)\.$/, '');
    const pulls = by[2] ? ` in ${listed(by[2].match(/#\d+/g))}` : '';
    return `${line} by ${listed(by[1].match(/@[\w-]+/g))}${pulls}`;
  }
  const credit = CREDIT.exec(whole);
  let text = credit ? whole.slice(0, credit.index) : whole;
  const reported = REPORTED.exec(text);
  if (reported) text = text.slice(0, reported.index);
  let line = summary(text);
  if (reported) {
    const issues = reported[1].match(/#\d+/g).join(', ');
    line = /[.!?]$/.test(line) ? `${line.slice(0, -1)} (${issues})${line.at(-1)}` : `${line} (${issues})`;
  }
  if (!credit) return line;
  return `${line}${/[.!?]$/.test(line) ? '' : '.'} ${thanks(credit[1].match(/@[\w-]+/g))}`;
}

function summary(text) {
  const lead = /^\*\*(.+?)\*\*/.exec(text);
  if (lead && (lead[1].length >= 25 || /[.!?]$/.test(lead[1]))) return cut(lead[1]);
  const plain = text.replace(/\*\*/g, '');
  const sentence = /^.+?[.!?](?=\s+[A-Z(*`]|$)/.exec(plain);
  return cut((sentence ? sentence[0] : plain).replace(/[.:]$/, (p) => (p === ':' ? '' : p)));
}

/** The top-level entries of some CHANGELOG text, each with its wrapped lines joined. */
function entries(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('- ')) out.push(line.slice(2));
    else if (out.length > 0 && /^ {2}\S/.test(line)) out[out.length - 1] += ` ${line.trim()}`;
  }
  return out;
}

/**
 * What a release changed, a line each. A section written in `###` groups is summed up by its
 * group names, which is what those were written as; a group that only says "Fixed" gives its
 * entries instead, and changes for contributors are left to the CHANGELOG.
 */
export function highlights(section) {
  const groups = section.split(/^### /m);
  if (groups.length === 1) return entries(section).map(headline);
  const out = [];
  for (const group of groups.slice(1)) {
    const [heading, ...body] = group.split('\n');
    const name = heading.trim();
    if (CONTRIBUTOR_HEADINGS.has(name.toLowerCase())) continue;
    if (GENERIC_HEADINGS.has(name.toLowerCase())) {
      const lower = (h) => (/^[A-Z][a-z]/.test(h) ? h[0].toLowerCase() + h.slice(1) : h);
      out.push(...entries(body.join('\n')).map((e) => `${name}: ${lower(headline(e))}`));
    } else if (/and a few smaller things$/i.test(name)) {
      // A heading for a mixture names none of it.
      out.push(...entries(body.join('\n')).map(headline));
    } else {
      out.push(name);
    }
  }
  return out;
}

/**
 * How to update, which the app's own Update button already covers. A release page lists what
 * changed; an entry that is only instructions for getting it stays in the CHANGELOG.
 */
const isHowToUpdate = (line) => /^Updating from\b/i.test(line);

/** The paragraph a section opens with, before its first entry or group, when it is short. */
export function intro(section) {
  const first = section.split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim();
  if (first === '' || first.startsWith('- ') || first.startsWith('#')) return null;
  return first.length <= MAX_INTRO ? first : null;
}

/**
 * The whole release body. `assets` is what the release carries: every platform for a new one,
 * and for an old one whatever it was actually built for -- before 1.10.0, only Windows.
 */
export function releaseNotes(changelog, version, assets = Object.values(assetsFor(version))) {
  const section = changelogSection(changelog, version);
  if (section === null) throw new Error(`CHANGELOG.md has no "## ${version}" section`);

  const all = isInFull(changelog, version) ? fullLines(section) : highlights(section).filter((h) => !isHowToUpdate(h));
  const shown = all.slice(0, MAX_HIGHLIGHTS).map((h) => `- ${h}`);
  if (all.length > MAX_HIGHLIGHTS) shown.push(`- ...and ${all.length - MAX_HIGHLIGHTS} more`);

  const opening = intro(section);
  const anchor = version.replace(/\./g, '');
  const downloads = PLATFORMS.filter(([rid]) => assets.some((a) => a.endsWith(`-${rid}.zip`)))
    .map(([rid, name]) => `${name} \`${rid}\``);

  // Marked on the page itself, where the app reads it before an update (notesFromBody in
  // dotnet/App/Update/Notes.cs). An HTML comment, so GitHub shows nothing.
  const mark = isImportant(changelog, version) ? `${IMPORTANT_MARK}\n\n` : '';

  return `${mark}${opening ? `${opening}\n\n` : ''}${shown.join('\n')}

Everything in this release: [CHANGELOG.md](${CHANGELOG_URL}#${anchor})

**Download** the zip for your system below: ${downloads.join(' · ')}. Unzip it anywhere and run the launcher inside.
`;
}

/** Enough history for any install worth updating; the rest is a link away. */
export const MAX_NOTES_VERSIONS = 60;

/**
 * The patch notes as data, for the app rather than a release page: `release-notes.json` in
 * every package, what the first start after an update says it brought. `dates` is each
 * version's release day where it is known.
 */
export function notesJson(changelog, dates = {}) {
  return {
    versions: changelogVersions(changelog)
      .slice(0, MAX_NOTES_VERSIONS)
      .map((version) => ({
        version,
        date: dates[version] ?? null,
        important: isImportant(changelog, version),
        highlights: isInFull(changelog, version)
          ? fullLines(changelogSection(changelog, version) ?? '')
          : highlights(changelogSection(changelog, version) ?? '').filter((h) => !isHowToUpdate(h)),
      })),
  };
}

/**
 * Each released version's day, from its tag. Empty where there are no tags to read -- a
 * shallow checkout -- which leaves the dates null rather than wrong.
 */
export function tagDates(cwd = root) {
  const out = spawnSync('git', ['for-each-ref', 'refs/tags', '--format=%(refname:short) %(creatordate:short)'], {
    cwd,
    encoding: 'utf8',
  });
  const dates = {};
  for (const line of (out.stdout ?? '').split('\n')) {
    const [tag, date] = line.trim().split(' ');
    if (tag && /^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) dates[tag.replace(/^v/, '')] = date;
  }
  return dates;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = (process.argv[2] ?? '').replace(/^v/, '');
  if (!version) {
    console.error('usage: node scripts/release-notes.mjs <version>');
    process.exit(1);
  }
  process.stdout.write(releaseNotes(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), version));
}
