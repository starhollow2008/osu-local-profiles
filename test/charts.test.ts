import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { rankChart } from '../web/js/charts.js';
import { installMessages } from '../web/js/i18n.js';

installMessages(JSON.parse(fs.readFileSync(new URL('../web/i18n/en.json', import.meta.url), 'utf8')));

function plotted(markup: string) {
  const encoded = markup.match(/data-chart-points="([^"]+)"/)?.[1];
  assert.ok(encoded, 'chart should contain its plotted points');
  return JSON.parse(
    encoded.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'),
  ) as { x: number; title: string }[];
}

test('global rank chart extends the earliest rank baseline back to the Created/Joined date', () => {
  const points = plotted(rankChart([
    { at: 100, rank: 500_000 },
    { at: 200, rank: 400_000 },
  ], { startAt: 0 }));

  assert.equal(points[0]!.x, 0);
  assert.equal(points[1]!.x, 50);
  assert.equal(points.at(-1)?.x, 100);
});

test('the rank baseline tooltip is localized while keeping its strong emphasis', () => {
  const points = plotted(rankChart([
    { at: 100, rank: 500_000 },
    { at: 200, rank: 400_000 },
  ], { startAt: 0 }));

  assert.equal(points[0]!.title, '<strong>Before recorded rank history</strong>');
});

test('global rank chart never crops rank samples when the supplied start date is later', () => {
  const points = plotted(rankChart([
    { at: 100, rank: 500_000 },
    { at: 200, rank: 400_000 },
  ], { startAt: 150 }));

  assert.equal(points[0]!.x, 0);
  assert.equal(points.at(-1)?.x, 100);
});
