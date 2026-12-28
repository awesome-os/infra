import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  canonicalizeJson,
  hashCanonicalJson,
  stripVolatileFields,
} from '../src/determinism.mts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

test('canonicalizeJson sorts object keys recursively regardless of insertion order', () => {
  const a = {
    z: 1,
    a: { d: true, b: [3, { y: 'y', x: 'x' }, 1] },
    m: undefined,
  };
  const b = {
    a: { b: [3, { x: 'x', y: 'y' }, 1], d: true },
    z: 1,
  };
  assert.equal(canonicalizeJson(a), canonicalizeJson(b));
  assert.equal(canonicalizeJson(a), '{"a":{"b":[3,{"x":"x","y":"y"},1],"d":true},"z":1}');
});

test('stripVolatileFields removes default and custom volatile keys recursively', () => {
  const input = {
    name: 'awesome-os',
    generatedAt: '2026-01-01T00:00:00.000Z',
    timestamp: 1700000000,
    nested: {
      mtime: 12345,
      updatedAt: '2026-02-02T00:00:00.000Z',
      keep: 'yes',
    },
    items: [{ id: 1, timestamp: 99, custom: 'drop' }],
  };

  assert.deepEqual(stripVolatileFields(input), {
    name: 'awesome-os',
    nested: { keep: 'yes' },
    items: [{ id: 1, custom: 'drop' }],
  });

  assert.deepEqual(stripVolatileFields(input, ['custom', 'generatedAt']), {
    name: 'awesome-os',
    timestamp: 1700000000,
    nested: { mtime: 12345, updatedAt: '2026-02-02T00:00:00.000Z', keep: 'yes' },
    items: [{ id: 1, timestamp: 99 }],
  });
});

test('hashCanonicalJson is identical across synthetic wall-clock values and shuffled keys', () => {
  const run1 = {
    generatedAt: '2026-01-01T00:00:00.000Z',
    timestamp: 1000,
    zeta: { updatedAt: '2026-01-01', beta: 2, alpha: 1 },
    alpha: [
      { mtime: 111, k2: 'v2', k1: 'v1' },
      { name: 'item-2', generatedAt: 't1' },
    ],
  };

  const run2 = {
    alpha: [
      { k1: 'v1', k2: 'v2', mtime: 999999 },
      { generatedAt: 't2-different', name: 'item-2' },
    ],
    zeta: { alpha: 1, beta: 2, updatedAt: '2099-12-31' },
    timestamp: 999999999,
    generatedAt: '2099-12-31T23:59:59.999Z',
  };

  const h1 = hashCanonicalJson(run1);
  const h2 = hashCanonicalJson(run2);
  assert.equal(h1.length, 64);
  assert.equal(h1, h2);

  const mutated = { ...run2, zeta: { alpha: 1, beta: 3 } };
  assert.notEqual(hashCanonicalJson(mutated), h1);
});

test('check-determinism CLI passes --check --json with deterministic seed', () => {
  const out = execFileSync(
    process.execPath,
    ['tools/check-determinism.mts', '--check', '--json', '--seed', '42'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  const parsed = JSON.parse(out) as {
    ok: boolean;
    seed: string;
    check: boolean;
    elapsedMs: number;
    results: Array<{ path: string; sha256: string; invariant: boolean }>;
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.seed, '42');
  assert.equal(parsed.check, true);
  assert.ok(parsed.elapsedMs >= 0);
  assert.ok(parsed.results.length >= 2);
  for (const r of parsed.results) {
    assert.equal(r.invariant, true);
    assert.equal(r.sha256.length, 64);
  }
});
