import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const program = fs.readFileSync(path.join(root, 'dotnet/App/Program.cs'), 'utf8');

test('the metadata worker is awaited after host cancellation and before database disposal', () => {
  const stop = program.indexOf('await app.StopAsync();');
  const dispose = program.indexOf('await app.DisposeAsync();', stop);
  assert.ok(stop >= 0, 'host shutdown exists');
  assert.ok(dispose > stop, 'host is disposed after it stops');
  const workerAwait = program.indexOf('await metadataWorkerTask;', stop);
  assert.ok(workerAwait > stop && workerAwait < dispose, 'metadata worker finishes before host/database disposal');
  assert.match(program, /var metadataWorkerTask = new FavoriteMetadataWorker\([\s\S]*?\.Run\(app\.Lifetime\.ApplicationStopping\);/);
});
