/**
 * Build the portable distribution: a folder the user extracts anywhere and runs.
 *
 *   npm run package [-- --rid <rid>]
 *
 * The result needs nothing installed -- not the .NET runtime, not osu!'s SDK. `data/` is
 * created beside the app, so the whole folder can be copied or carried on a stick and it keeps
 * its profiles.
 *
 * The app goes in `app/`, self-contained, with osu!'s calculators inside it, published and
 * checked by scripts/build-pp-helper.mjs. Beside it go the page, the tray launcher, and on macOS
 * and Linux the script that starts it.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCheckedApp, defaultRid } from './build-pp-helper.mjs';
import { launcherFor, readmeFor } from './package-files.mjs';
import { buildLauncher } from './build-launcher.mjs';
import { notesJson, tagDates } from './release-notes.mjs';

const root = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const realRoot = fs.realpathSync(root);
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

// `--native`, which chose the C# app while the Node one was still the release, is accepted and
// changes nothing: every package is the C# app.
const target = process.argv.includes('--rid')
  ? process.argv[process.argv.indexOf('--rid') + 1]
  : defaultRid();

/*
 * A package can only be built on the machine it is for -- the same OS *and* the same
 * architecture. The app is checked by running it here, against the pp helper and against its
 * own untrimmed build, before it ships; and the macOS tray launcher needs cgo, which does not
 * cross-compile. Failing here beats shipping an archive whose app nobody has seen start.
 *
 * Compared against `defaultRid()` rather than `process.arch`, so an x64 Node under Rosetta is
 * still allowed to build the x64 package.
 */
const hostRid = defaultRid();
if (target !== hostRid) {
  console.error(`\n  cannot build a ${target} package on ${hostRid}.`);
  console.error('  The app is checked by running it on the machine that builds it.');
  console.error(`  Run this on a ${target} machine.\n`);
  process.exit(1);
}

// The OS half of the RID. Past the guard above, `target` and the host agree, so either
// answers -- several later steps (the launcher script, the README) differ by platform and
// not by architecture, and want this rather than the whole RID.
const hostOs = target.split('-')[0];

const nameArg = process.argv.indexOf('--name');
const name = nameArg >= 0
  ? process.argv[nameArg + 1]
  : `osu-local-profiles-${pkg.version}-${target}`;
if (
  typeof name !== 'string' ||
  name.length === 0 ||
  name.startsWith('--') ||
  name === '.' ||
  name === '..' ||
  path.basename(name) !== name ||
  !/^[a-zA-Z0-9._-]+$/.test(name)
) {
  throw new Error('--name must be a non-empty folder name without path separators');
}
const distRoot = path.join(realRoot, 'dist');
const out = path.resolve(distRoot, name);
if (path.dirname(out) !== distRoot) {
  throw new Error('--name must resolve to a direct child folder of dist');
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function rejectLink(target, stat, label) {
  // On Windows, lstat reports directory junctions as symbolic links too. Do not use stat:
  // it follows the reparse point before we get a chance to reject it.
  if (stat?.isSymbolicLink()) throw new Error(`${label} must not be a symlink or reparse point: ${target}`);
}

function assertSafeDistRoot() {
  const stat = lstatOrNull(distRoot);
  rejectLink(distRoot, stat, 'dist');
  if (!stat) fs.mkdirSync(distRoot);
  else if (!stat.isDirectory()) throw new Error(`dist must be a directory: ${distRoot}`);
  const real = fs.realpathSync(distRoot);
  if (real !== path.join(realRoot, 'dist')) throw new Error(`dist must resolve to the repository's canonical dist folder: ${distRoot}`);
}

function assertSafeOutput() {
  // lstat also sees a dangling symlink, unlike existsSync/stat.
  rejectLink(out, lstatOrNull(out), 'package output');
  const realParent = fs.realpathSync(path.dirname(out));
  if (realParent !== distRoot) throw new Error(`package output parent must be the canonical dist folder: ${out}`);
}

function assertSafeDataPath(target) {
  rejectLink(target, lstatOrNull(target), 'portable data folder');
}

assertSafeDistRoot();
assertSafeOutput();

function copyDir(from, to, filter) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (filter && !filter(src, entry)) continue;
    if (entry.isDirectory()) copyDir(src, dst, filter);
    else fs.copyFileSync(src, dst);
  }
}

function sizeOf(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    total += entry.isDirectory() ? sizeOf(p) : fs.statSync(p).size;
  }
  return total;
}

const mb = (bytes) => `${(bytes / 1048576).toFixed(0)}MB`;

console.log(`\n  packaging ${name}\n`);

// `dist/<release>/data` belongs to whoever last ran this portable folder, not the build. Keep it
// outside the folder while replacing the binaries, then restore it after the clean release zip
// has been made. Otherwise rebuilding over a folder that was itself launched would erase profiles.
// Do not even inspect out/data until the output itself has been proven to be a real child
// of the canonical dist folder: a junction here could otherwise move repository data away.
assertSafeOutput();
const existingData = path.join(out, 'data');
assertSafeDataPath(existingData);
const preservedData = path.join(distRoot, `${name}.data-preserved-${process.pid}`);
if (lstatOrNull(existingData)) {
  assertSafeOutput();
  assertSafeDataPath(existingData);
  fs.renameSync(existingData, preservedData);
}
function restoreExistingData() {
  if (!fs.existsSync(preservedData)) return;
  try {
    assertSafeOutput();
    const destination = path.join(out, 'data');
    assertSafeDataPath(destination);
    fs.rmSync(destination, { recursive: true, force: true });
    assertSafeOutput();
    fs.mkdirSync(out, { recursive: true });
    fs.renameSync(preservedData, destination);
    console.log('  restored the existing portable data/ folder; the zip remains a clean install');
  } catch (error) {
    process.stderr.write(`  portable data is safe at ${preservedData}: ${error.message}\n`);
  }
}
// Also restore on a normal build error, not only after a successful archive.
process.on('exit', restoreExistingData);

assertSafeOutput();
fs.rmSync(out, { recursive: true, force: true });
assertSafeOutput();
fs.mkdirSync(out, { recursive: true });

/* ------------------------------------------------------------ 1. the app */

/*
 * Self-contained, with osu!'s calculators in-process. Checked against the full helper on every
 * pp parity request, or the build fails; trimmed only past the checks against the untrimmed app,
 * here on this platform, and untrimmed otherwise.
 */
console.log('  building the app (self-contained)...');
const app = buildCheckedApp(path.join(out, 'app'), target);
console.log(`    ${mb(app.before)} -> ${mb(app.after)}: ${app.slim ? 'trimmed' : 'untrimmed'} app -- ${app.reason}\n`);
// Said where a run's summary shows it, so a platform shipping the untrimmed app is noticed.
if (process.env.GITHUB_ACTIONS) {
  console.log(`::${app.slim ? 'notice' : 'warning'} title=app (${target})::${app.slim ? 'trimmed' : 'untrimmed'} app, ${mb(app.after)}: ${app.reason}`);
}

/*
 * The helper's source, beside it: Settings can build the same helper against a player's own
 * osu! source (dotnet/App/Calc/SourceHelper.cs, roadmap 5.70), and a package has nothing else to
 * build it from. One file, and the one the shipped calculator was built from.
 */
fs.mkdirSync(path.join(out, 'tools', 'PpCalculator'), { recursive: true });
fs.copyFileSync(
  path.join(root, 'tools', 'PpCalculator', 'Program.cs'),
  path.join(out, 'tools', 'PpCalculator', 'Program.cs'),
);

/*
 * The rosu-pp wrapper's source, the same way (dotnet/App/Calc/RosuHelper.cs, #66): Settings builds it
 * on the player's machine, where cargo fetches rosu-pp. Never rosu-pp itself, built or not.
 */
for (const file of ['Cargo.toml', 'Cargo.lock', path.join('src', 'main.rs')]) {
  fs.mkdirSync(path.dirname(path.join(out, 'tools', 'RosuCalculator', file)), { recursive: true });
  fs.copyFileSync(path.join(root, 'tools', 'RosuCalculator', file), path.join(out, 'tools', 'RosuCalculator', file));
}

/* ------------------------------------------------------------ 2. the page */

console.log('  copying the page...');
// The .d.ts files beside the page's modules exist only so the tests can typecheck them.
copyDir(path.join(root, 'web'), path.join(out, 'web'), (src) => !src.endsWith('.d.ts'));

// A trimmed manifest: the version, and the repository the update check reads.
fs.writeFileSync(
  path.join(out, 'package.json'),
  `${JSON.stringify(
    {
      name: pkg.name,
      version: pkg.version,
      private: true,
      description: pkg.description,
      // Kept because the update check reads the repository from here rather than having
      // the address written down a second time in the source.
      repository: pkg.repository,
    },
    null,
    2,
  )}\n`,
);

/* --------------------------------------------------------- 3. the launcher */

/*
 * The launcher and the README are built in scripts/package-files.mjs, as pure functions of
 * the platform. They live there so the macOS and Linux versions can be tested from here --
 * otherwise the only way to see them would be to build on macOS and on Linux, which is
 * exactly the position this project is trying not to be in.
 */

// The tray launcher: what the user opens. See tools/launcher and scripts/build-launcher.mjs.
console.log('  building the tray launcher...');
const trayExecutable = buildLauncher(out, target, pkg.version);

// On macOS and Linux, the script earlier releases' launchers run again after an update.
const launcher = launcherFor(hostOs);
if (launcher !== null) {
  fs.writeFileSync(path.join(out, launcher.name), launcher.content);
  fs.chmodSync(path.join(out, launcher.name), launcher.mode);
  // The publish keeps the app's mode, but say so explicitly rather than depend on it: an
  // archive whose app is not executable starts on nothing.
  fs.chmodSync(path.join(out, 'app', 'osu-local-profiles-app'), 0o755);
}

fs.writeFileSync(path.join(out, 'README.txt'), readmeFor(hostOs));

/*
 * The licence and the notices travel with every build. A build is this program conveyed as
 * object code, which AGPL-3.0 (section 6) says must come with the licence; the notices credit
 * osu-web's artwork in web/osu-web/ and everything else a build bundles.
 */
for (const file of ['LICENSE', 'THIRD-PARTY-NOTICES.md']) {
  fs.copyFileSync(path.join(root, file), path.join(out, file));
}

/*
 * What each version changed, a line per change: what the app shows after an update, with no
 * network needed to say it (dotnet/App/Update/Notes.cs, roadmap 5.66).
 */
fs.writeFileSync(
  path.join(out, 'release-notes.json'),
  `${JSON.stringify(notesJson(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), tagDates()))}\n`,
);

/* -------------------------------------------------------- 4. verify it works */

/*
 * Start the packaged app from an unrelated working directory and confirm it found its pp
 * calculator.
 *
 * This exists because the first build of a package looked perfectly fine and silently
 * recorded no pp: the helper's path was resolved from the working directory, which is
 * wherever Explorer happens to start a double-clicked process. A packaged build that tracks
 * scores without pp is worse than one that fails outright, so it is checked here rather than
 * left for a user to discover.
 */
console.log('\n  verifying the packaged build...');
const probe = spawnSync(path.join(out, 'app', `osu-local-profiles-app${hostOs === 'win' ? '.exe' : ''}`), ['--check-only'], {
  cwd: path.parse(out).root,
  encoding: 'utf8',
  timeout: 240_000,
});

const output = `${probe.stdout ?? ''}${probe.stderr ?? ''}`;
if (probe.error) throw probe.error;
if (!output.includes("pp: osu!'s official calculator")) {
  console.error(output.split('\n').slice(-15).join('\n'));
  throw new Error(
    'the packaged build could not find its pp calculator -- it would track scores with no pp',
  );
}
if (!output.includes("rank curves: can read data.ppy.sh's archives")) {
  console.error(output.split('\n').slice(-15).join('\n'));
  throw new Error("the packaged build cannot read data.ppy.sh's archives -- its rank curves would never update (docs/rank-self-update.md)");
}
console.log("    starts from any directory, finds its pp calculator, and can read data.ppy.sh's archives");

// The launcher is a separate program, built for this package: check it runs and is this release.
const launcherVersion = spawnSync(trayExecutable, ['--version'], { encoding: 'utf8', timeout: 30_000 });
if (launcherVersion.stdout?.trim() !== pkg.version) {
  throw new Error(
    `the tray launcher did not report ${pkg.version}: ${launcherVersion.stdout ?? ''}${launcherVersion.stderr ?? launcherVersion.error ?? ''}`,
  );
}
console.log(`    the tray launcher runs, and is ${pkg.version}`);

// The check created a config and an empty database. Ship a clean folder: the first real
// run should build `data/` itself, so the user starts genuinely fresh.
assertSafeOutput();
const generatedData = path.join(out, 'data');
assertSafeDataPath(generatedData);
fs.rmSync(generatedData, { recursive: true, force: true });

/* ---------------------------------------------------------------- 5. done */

const total = sizeOf(out);
console.log(`\n  ${path.relative(root, out)}  (${mb(total)})`);
for (const entry of fs.readdirSync(out, { withFileTypes: true })) {
  const p = path.join(out, entry.name);
  const size = entry.isDirectory() ? sizeOf(p) : fs.statSync(p).size;
  console.log(`    ${mb(size).padStart(6)}  ${entry.name}${entry.isDirectory() ? '/' : ''}`);
}
/* ------------------------------------------------------------ 6. the zip */

const zip = `${out}.zip`;

/**
 * Zip `parent/folder` as `folder/...`, which is how the updater reads every archive (it drops
 * that first level). No zip library: Node has no built-in archiver, and this is the one place
 * a platform tool is simpler than a dependency.
 */
function zipFolder(parent, folder, to) {
  fs.rmSync(to, { force: true });
  const zipped =
    process.platform === 'win32'
      ? spawnSync('powershell', [
          '-NoProfile',
          '-Command',
          `Compress-Archive -Path '${path.join(parent, folder)}' -DestinationPath '${to}' -Force`,
        ])
      : spawnSync('zip', ['-qr', to, folder], { cwd: parent });
  return zipped.status === 0 && fs.existsSync(to);
}

// The folder is the deliverable either way.
if (zipFolder(distRoot, name, zip)) {
  console.log(`\n  ${path.relative(root, zip)}  (${mb(fs.statSync(zip).size)} to download)`);
} else {
  console.log('\n  could not create the zip -- ship the folder itself, it is complete');
}

// Keep the portable folder usable in place without ever putting a developer's data in the zip.
restoreExistingData();
