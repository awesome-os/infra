import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadDeps } from '../src/deps.mts';
import { buildUnifiedIdentityRegistry } from '../src/identity.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('buildUnifiedIdentityRegistry assigns deterministic URNs, labels, and grades across all 80 repos', () => {
  const deps = loadDeps(root);
  const reg = buildUnifiedIdentityRegistry(deps, '2026-12-25T12:00:00.000Z');

  assert.equal(reg.schemaVersion, 1);
  assert.equal(reg.totals.repos, 80);
  assert.equal(reg.totals.byOrg['awesome-os'], 70);
  assert.equal(reg.totals.byOrg['stealify'], 9);
  assert.equal(reg.totals.byOrg['dockerimages'], 1);

  const uv = reg.entries.find((e) => e.repo === 'awesome-os/cap-uv-arena');
  assert.ok(uv);
  assert.equal(uv.urn, 'urn:b8g:cap:awesome-os/cap-uv-arena@t83251743');
  assert.equal(uv.grade, 'S');
  assert.equal(uv.qualityScore, 100);
  assert.ok(uv.labels.includes('org:awesome-os'));
  assert.ok(uv.labels.includes('release:triplet'));
  assert.ok(uv.labels.includes('graph:connected'));

  const wasiWeb = reg.entries.find((e) => e.repo === 'awesome-os/cap-b8g-wasi-web');
  assert.ok(wasiWeb);
  assert.equal(wasiWeb.urn, 'urn:b8g:cap:awesome-os/cap-b8g-wasi-web@tf2cde25e');
  assert.equal(wasiWeb.targetTuple, 'web(wasm32-simd)-wasi-wasm32');

  const stealifyNode = reg.entries.find((e) => e.repo === 'stealify/node');
  assert.ok(stealifyNode);
  assert.equal(stealifyNode.org, 'stealify');
  assert.ok(stealifyNode.labels.includes('org:stealify'));

  const docker = reg.entries.find((e) => e.repo === 'dockerimages/awesome-os');
  assert.ok(docker);
  assert.equal(docker.org, 'dockerimages');
  assert.ok(docker.labels.includes('org:dockerimages'));

  // Every entry has a unique URN
  const urns = new Set(reg.entries.map((e) => e.urn));
  assert.equal(urns.size, reg.entries.length);
});
