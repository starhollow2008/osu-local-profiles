import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { buildLauncher, launcherSource } from '../scripts/build-launcher.mjs';
import { defaultRid } from '../scripts/build-pp-helper.mjs';
import { trayLauncherFor } from '../scripts/package-files.mjs';

/*
 * The tray launcher (tools/launcher), built and run for real against a stand-in app: a small Go
 * program, test/fake-app, in the app's place. OSU_LOCAL_PROFILES_NO_TRAY runs it
 * with no icon and no dialogs, which is all that differs from a double-click -- a CI runner has
 * no tray to put an icon in, and nobody to click a dialog away.
 *
 * Needs Go, as building the launcher does. CI sets it up on all three platforms.
 */

const hasGo = spawnSync('go', ['version']).status === 0;
const skip = hasGo ? false : 'Go is not installed';
const tray = trayLauncherFor(defaultRid().split('-')[0] as 'win' | 'osx' | 'linux');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("the launcher's own tests pass", { skip, timeout: 900_000 }, () => {
  const result = spawnSync('go', ['test', './...'], { cwd: launcherSource, encoding: 'utf8', timeout: 900_000 });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});

let built: string | null = null;
const appName = `osu-local-profiles-app${process.platform === 'win32' ? '.exe' : ''}`;

/** The launcher and the stand-in app, built once for this run into a folder of their own. */
function builtLauncher(): string {
  if (built === null) {
    built = fs.mkdtempSync(path.join(os.tmpdir(), 'olp-launcher-build-'));
    buildLauncher(built, defaultRid(), 'test');
    const fake = spawnSync('go', ['build', '-o', path.join(built, 'app', appName), '.'], {
      cwd: path.join(process.cwd(), 'test', 'fake-app'),
      encoding: 'utf8',
      timeout: 900_000,
    });
    assert.equal(fake.status, 0, `${fake.stdout}${fake.stderr}`);
  }
  return built;
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * A packaged folder in miniature: the launcher, the stand-in app told what to do (test/fake-app),
 * and a config naming a port nothing answers on -- or the launcher would find a real app on 7272
 * and open its page instead of starting this one.
 */
async function appFolder(behaviour: 'update' | 'wait' | 'fail'): Promise<{ dir: string; exe: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'olp-launcher-app-'));
  fs.cpSync(path.join(builtLauncher(), tray.name), path.join(dir, tray.name), { recursive: true });
  fs.cpSync(path.join(builtLauncher(), 'app'), path.join(dir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'behaviour'), behaviour);
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data', 'config.json'), JSON.stringify({ port: await freePort() }));
  return { dir, exe: path.join(dir, ...tray.executable.split('/')) };
}

function launcherEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, OSU_LOCAL_PROFILES_NO_TRAY: '1' };
  delete env['OSU_LOCAL_PROFILES_LAUNCHER'];
  return env;
}

const events = (dir: string): string[] => {
  try {
    return fs.readFileSync(path.join(dir, 'events.log'), 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
};

async function waitFor(check: () => boolean, ms: number): Promise<void> {
  for (const until = Date.now() + ms; Date.now() < until && !check(); ) await sleep(100);
}

/** Removed with retries: on Windows a launcher that is just exiting still holds its file. */
async function remove(dir: string): Promise<void> {
  await sleep(500);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

/*
 * An update, as the app and the swapper perform it: the app starts a busy "swapper", writes its
 * pid where the real one goes, and exits 75. The launcher has to wait for it and then start the
 * launcher now at its path -- here the same one -- which runs the app again.
 */
test('after an update the launcher waits for the swap, then starts the new launcher', { skip, timeout: 900_000 }, async () => {
  const { dir, exe } = await appFolder('update');
  try {
    // Started from somewhere else entirely: the app's folder comes from the launcher's own path.
    const first = spawnSync(exe, [], { cwd: os.tmpdir(), env: launcherEnv(), encoding: 'utf8', timeout: 120_000 });
    assert.equal(first.status, 0, first.stderr);
    await waitFor(() => events(dir).length >= 3, 60_000);
    assert.deepEqual(events(dir), ['app started (tray)', 'swap finished', 'app started (tray)']);
    // Each start keeps the one before's output.
    assert.ok(fs.existsSync(path.join(dir, 'data', 'logs', 'app.previous.log')));
  } finally {
    await remove(dir);
  }
});

/*
 * The app must never outlive the launcher: it would be running with no icon anywhere. It holds
 * the launcher's end of a pipe as stdin, which closes however the launcher goes.
 */
test('the app stops when its launcher goes', { skip, timeout: 900_000 }, async () => {
  const { dir, exe } = await appFolder('wait');
  try {
    const launcher = spawn(exe, [], { cwd: dir, env: launcherEnv(), stdio: 'ignore' });
    await waitFor(() => events(dir).includes('waiting'), 60_000);
    assert.deepEqual(events(dir), ['waiting']);
    launcher.kill();
    await waitFor(() => events(dir).includes('stdin closed'), 30_000);
    assert.deepEqual(events(dir), ['waiting', 'stdin closed']);
  } finally {
    await remove(dir);
  }
});

test('an app that stops with an error ends the launcher with its status, and says why', { skip, timeout: 900_000 }, async () => {
  const { dir, exe } = await appFolder('fail');
  try {
    const result = spawnSync(exe, [], { cwd: dir, env: launcherEnv(), encoding: 'utf8', timeout: 120_000 });
    assert.equal(result.status, 3);
    assert.match(result.stderr, /No osu! installation found/);
    assert.match(fs.readFileSync(path.join(dir, 'data', 'logs', 'app.log'), 'utf8'), /No osu! installation found/);
  } finally {
    await remove(dir);
  }
});

test('a folder missing its app says what is missing, and that nothing needs installing', { skip, timeout: 900_000 }, async () => {
  const { dir, exe } = await appFolder('fail');
  try {
    fs.rmSync(path.join(dir, 'app', appName));
    const result = spawnSync(exe, [], { cwd: dir, env: launcherEnv(), encoding: 'utf8', timeout: 120_000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /app.osu-local-profiles-app(\.exe)? is missing from this folder/);
    assert.match(result.stderr, /Nothing needs installing/);
  } finally {
    await remove(dir);
  }
});

test('the launcher reports the version it was built as', { skip, timeout: 900_000 }, () => {
  const exe = path.join(builtLauncher(), ...tray.executable.split('/'));
  assert.equal(spawnSync(exe, ['--version'], { encoding: 'utf8' }).stdout.trim(), 'test');
});

/* -------------------------------------------------------------------- the swap */

/*
 * Roadmap 5.82: a release is installed by its own launcher (tools/launcher/swap.go), asked with
 * --apply-update. Here over an install from before 1.39, with the Node-era stand-ins it carried,
 * which the swap leaves behind.
 */
function stagedSwap(): { install: string; staged: string; launcher: string } {
  const install = fs.mkdtempSync(path.join(os.tmpdir(), 'olp-swap-'));
  const put = (rel: string, text = '') => {
    fs.mkdirSync(path.dirname(path.join(install, rel)), { recursive: true });
    fs.writeFileSync(path.join(install, rel), text);
  };
  put('package.json', JSON.stringify({ version: '1.40.0' }));
  put(`app/${appName}`, 'old app');
  put(process.platform === 'win32' ? 'node.exe' : 'node', 'stand-in');
  put('src/README.txt', 'placeholder');
  put('scripts/apply-update.mjs', 'placeholder');
  put('web/index.html', 'old page');
  put('data/profiles.db', "the player's scores");
  fs.cpSync(path.join(builtLauncher(), tray.name), path.join(install, tray.name), { recursive: true });

  const staged = path.join(install, 'data', 'update', '2.0.0');
  put('data/update/2.0.0/package.json', JSON.stringify({ version: '2.0.0' }));
  put('data/update/2.0.0/web/index.html', 'new page');
  put(`data/update/2.0.0/app/${appName}`, 'new app');
  fs.cpSync(path.join(builtLauncher(), tray.name), path.join(staged, tray.name), { recursive: true });
  return { install, staged, launcher: path.join(staged, ...tray.executable.split('/')) };
}

/** A pid that is certainly gone: the app has exited by the time the swapper looks. */
const exitedPid = (): number => spawnSync(process.execPath, ['-e', '']).pid ?? 1;

function assertSwapped(install: string): void {
  assert.equal(fs.readFileSync(path.join(install, 'web', 'index.html'), 'utf8'), 'new page');
  assert.equal(fs.readFileSync(path.join(install, 'app', appName), 'utf8'), 'new app');
  for (const gone of ['node.exe', 'node', 'src', 'scripts']) assert.ok(!fs.existsSync(path.join(install, gone)), `${gone} is gone`);
  assert.equal(fs.readFileSync(path.join(install, 'data', 'profiles.db'), 'utf8'), "the player's scores");
  assert.deepEqual(fs.readdirSync(install).filter((n) => n.startsWith('.rollback-')), []);
  assert.match(fs.readFileSync(path.join(install, 'data', 'update.log'), 'utf8'), /^OK: updated to 2\.0\.0\n/);
}

test('a release installs itself with its launcher', { skip, timeout: 900_000 }, async () => {
  const { install, staged, launcher } = stagedSwap();
  try {
    const args = ['--apply-update', '--install', install, '--staged', staged, '--pid', String(exitedPid()), '--no-relaunch'];
    const result = spawnSync(launcher, args, { encoding: 'utf8', timeout: 120_000 });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assertSwapped(install);
  } finally {
    await remove(install);
  }
});

process.on('exit', () => {
  if (built !== null) fs.rmSync(built, { recursive: true, force: true });
});
