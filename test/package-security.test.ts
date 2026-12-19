import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function withPackageFixture(
  prepare: (fixture: string, temporary: string) => void,
  verify: (fixture: string, temporary: string, result: ReturnType<typeof spawnSync>) => void,
) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'osu-package-links-'));
  const fixture = path.join(temporary, 'project');
  fs.mkdirSync(fixture);
  fs.cpSync(path.join(root, 'scripts'), path.join(fixture, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(fixture, 'package.json'),
    JSON.stringify({ name: 'package-link-test', version: '1.0.0', description: 'test' }),
  );

  try {
    prepare(fixture, temporary);
    const result = spawnSync(process.execPath, ['scripts/package.mjs', '--name', 'release'], {
      cwd: fixture,
      encoding: 'utf8',
      timeout: 10_000,
    });
    verify(fixture, temporary, result);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function directoryLink(target: string, link: string) {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

function assertRejected(result: ReturnType<typeof spawnSync>) {
  assert.notEqual(result.status, 0, `${result.stdout ?? ''}${result.stderr ?? ''}`);
  assert.match(`${result.stdout ?? ''}${result.stderr ?? ''}`, /symlink or reparse point|canonical dist folder/);
}

test('a dist junction cannot redirect packaging outside the repository', () => {
  withPackageFixture(
    (fixture, temporary) => {
      const outside = path.join(temporary, 'outside');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'marker.txt'), 'outside marker');
      fs.mkdirSync(path.join(fixture, 'data'));
      fs.writeFileSync(path.join(fixture, 'data', 'marker.txt'), 'repo data marker');
      directoryLink(outside, path.join(fixture, 'dist'));
    },
    (fixture, temporary, result) => {
      assertRejected(result);
      assert.equal(fs.readFileSync(path.join(temporary, 'outside', 'marker.txt'), 'utf8'), 'outside marker');
      assert.equal(fs.readFileSync(path.join(fixture, 'data', 'marker.txt'), 'utf8'), 'repo data marker');
    },
  );
});

test('a release junction cannot preserve, remove, or overwrite an outside data folder', () => {
  withPackageFixture(
    (fixture, temporary) => {
      const outside = path.join(temporary, 'outside');
      fs.mkdirSync(outside);
      fs.mkdirSync(path.join(outside, 'data'));
      fs.writeFileSync(path.join(outside, 'marker.txt'), 'outside marker');
      fs.writeFileSync(path.join(outside, 'data', 'marker.txt'), 'outside data marker');
      const dist = path.join(fixture, 'dist');
      fs.mkdirSync(dist);
      directoryLink(outside, path.join(dist, 'release'));
      fs.mkdirSync(path.join(fixture, 'data'));
      fs.writeFileSync(path.join(fixture, 'data', 'marker.txt'), 'repo data marker');
    },
    (fixture, temporary, result) => {
      assertRejected(result);
      assert.equal(fs.readFileSync(path.join(temporary, 'outside', 'marker.txt'), 'utf8'), 'outside marker');
      assert.equal(fs.readFileSync(path.join(temporary, 'outside', 'data', 'marker.txt'), 'utf8'), 'outside data marker');
      assert.equal(fs.readFileSync(path.join(fixture, 'data', 'marker.txt'), 'utf8'), 'repo data marker');
    },
  );
});

test('a release junction cannot reach back into the repository data folder', () => {
  withPackageFixture(
    (fixture) => {
      const dist = path.join(fixture, 'dist');
      fs.mkdirSync(dist);
      fs.mkdirSync(path.join(fixture, 'data'));
      fs.writeFileSync(path.join(fixture, 'data', 'marker.txt'), 'repo data marker');
      directoryLink(fixture, path.join(dist, 'release'));
    },
    (fixture, _temporary, result) => {
      assertRejected(result);
      assert.equal(fs.readFileSync(path.join(fixture, 'data', 'marker.txt'), 'utf8'), 'repo data marker');
    },
  );
});

test('a data junction inside a normal release cannot move or preserve outside data', () => {
  withPackageFixture(
    (fixture, temporary) => {
      const outside = path.join(temporary, 'outside');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'marker.txt'), 'outside marker');
      const release = path.join(fixture, 'dist', 'release');
      fs.mkdirSync(release, { recursive: true });
      directoryLink(outside, path.join(release, 'data'));
      fs.mkdirSync(path.join(fixture, 'data'));
      fs.writeFileSync(path.join(fixture, 'data', 'marker.txt'), 'repo data marker');
    },
    (fixture, temporary, result) => {
      assertRejected(result);
      assert.equal(fs.readFileSync(path.join(temporary, 'outside', 'marker.txt'), 'utf8'), 'outside marker');
      assert.equal(fs.readFileSync(path.join(fixture, 'dist', 'release', 'data', 'marker.txt'), 'utf8'), 'outside marker');
      assert.equal(fs.readFileSync(path.join(fixture, 'data', 'marker.txt'), 'utf8'), 'repo data marker');
      assert.equal(fs.lstatSync(path.join(fixture, 'dist', 'release', 'data')).isSymbolicLink(), true);
    },
  );
});
