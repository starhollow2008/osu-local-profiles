import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function runPackageWithName(args: string[]) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'osu-package-name-'));
  const fixture = path.join(temporary, 'project');
  fs.mkdirSync(fixture);
  fs.cpSync(path.join(root, 'scripts'), path.join(fixture, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(fixture, 'package.json'),
    JSON.stringify({ name: 'package-name-test', version: '1.0.0', description: 'test' }),
  );

  try {
    const result = spawnSync(process.execPath, ['scripts/package.mjs', ...args], {
      cwd: fixture,
      encoding: 'utf8',
      timeout: 10_000,
    });
    return {
      ...result,
      output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
      fixture,
    };
  } finally {
    // The fixture is deliberately disposable: even a regression to `--name ..` cannot
    // remove or overwrite the real checkout running this test.
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

test('package output names cannot target dist itself, its parent, or another path', () => {
  for (const name of ['.', '..', '../outside', 'nested/name', 'nested\\name']) {
    const result = runPackageWithName(['--name', name]);
    assert.notEqual(result.status, 0, `--name ${JSON.stringify(name)} must fail`);
    assert.match(result.output, /--name must be a non-empty folder name/);
  }
});

test('package output name cannot be empty or missing', () => {
  for (const args of [['--name', ''], ['--name']]) {
    const result = runPackageWithName(args);
    assert.notEqual(result.status, 0, `arguments ${JSON.stringify(args)} must fail`);
    assert.match(result.output, /--name must be a non-empty folder name/);
  }
});
