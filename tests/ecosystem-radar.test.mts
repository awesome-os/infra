import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  buildRadarSnapshot,
  formatHistoryRow,
  parseWatchlist,
  renderRadarMarkdown,
  upsertHistoryNdjson,
} from '../src/ecosystem-radar.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('manifests/ecosystem-watchlist.json parses cleanly', () => {
  const wl = parseWatchlist(
    fs.readFileSync(join(root, 'manifests', 'ecosystem-watchlist.json'), 'utf8'),
  );
  assert.equal(wl.schemaVersion, 1);
  assert.ok(wl.orgs.includes('awesome-os'));
  assert.ok(wl.upstreams.some((u) => u.repo === 'matomo-org/matomo' && u.branch === '6.x-dev'));
});

test('buildRadarSnapshot sorts deterministically and renders Markdown table', () => {
  const snap = buildRadarSnapshot(
    [
      { org: 'stealify', repoCount: 9, totalStars: 10, openIssues: 1 },
      { org: 'awesome-os', repoCount: 72, totalStars: 50, openIssues: 3 },
    ],
    [
      {
        repo: 'matomo-org/matomo',
        category: 'analytics',
        relatesTo: 'cap-analytics',
        branch: '6.x-dev',
        sha: 'd9520763eb1431ce9c62cf65edefba97747db925',
        pushedAt: '2026-12-30T08:00:00Z',
        stars: 20000,
        openIssues: 1000,
        latestTag: '5.3.0',
      },
    ],
    '2026-12-30T08:15:00.000Z',
  );
  assert.equal(snap.orgs[0]?.org, 'awesome-os');
  const md = renderRadarMarkdown(snap);
  assert.match(md, /Awesome-OS Ecosystem & Community Radar/);
  assert.match(md, /`d952076`/);
  assert.match(md, /`6\.x-dev`/);
  assert.match(md, /Downloads/);

  const row = formatHistoryRow(snap);
  const h1 = upsertHistoryNdjson('', row);
  const h2 = upsertHistoryNdjson(h1, row);
  assert.equal(h1, h2);
  assert.equal(h2.trim().split('\n').length, 1);
});
