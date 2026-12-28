/**
 * @file tools/check-determinism.mts
 * @description Zero-dependency CLI verifying canonical SHA-256 determinism
 * across key JSON manifests with optional `--check`, `--json`, and `--seed`.
 *
 * Usage:
 *   node tools/check-determinism.mts
 *   node tools/check-determinism.mts --check
 *   node tools/check-determinism.mts --check --json --seed 42
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_VOLATILE_KEYS, hashCanonicalJson } from '../src/determinism.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULT_MANIFESTS: readonly string[] = [
  'manifests/identity-registry.json',
  'DEPS.json',
  'manifests/mirrors.json',
  'manifests/org-history-graph.json',
];

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

function parseSeed(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--seed' && i + 1 < args.length) return args[i + 1];
    if (arg.startsWith('--seed=')) return arg.slice('--seed='.length);
  }
  return '0';
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedToInt(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function shuffleWithVolatile(value: unknown, rng: () => number, synthTs: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => shuffleWithVolatile(item, rng, synthTs));
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const src = value as Record<string, unknown>;
  const keys = Object.keys(src);
  for (let i = keys.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = keys[i];
    keys[i] = keys[j];
    keys[j] = tmp;
  }
  const out: Record<string, unknown> = { generatedAt: synthTs };
  for (const key of keys) {
    out[key] = shuffleWithVolatile(src[key], rng, synthTs);
  }
  return out;
}

if (isEntrypoint()) {
  const start = performance.now();
  const args = process.argv.slice(2);
  const checkMode = args.includes('--check');
  const asJson = args.includes('--json');
  const seed = parseSeed(args);
  const rng = mulberry32(seedToInt(seed));

  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--seed') {
      i++;
      continue;
    }
    if (arg.startsWith('--')) continue;
    positional.push(arg);
  }

  const targets = (positional.length > 0 ? positional : DEFAULT_MANIFESTS).filter((rel) =>
    existsSync(resolve(root, rel)),
  );

  const results = targets.map((rel) => {
    const abs = resolve(root, rel);
    const parsed = JSON.parse(readFileSync(abs, 'utf8')) as unknown;
    const sha256 = hashCanonicalJson(parsed, DEFAULT_VOLATILE_KEYS);
    let invariant = true;
    if (checkMode) {
      const perturbed = shuffleWithVolatile(parsed, rng, `2099-01-01T00:00:00.000Z#${seed}`);
      const rehash = hashCanonicalJson(perturbed, DEFAULT_VOLATILE_KEYS);
      invariant = sha256 === rehash;
    }
    return { path: rel, sha256, invariant };
  });

  const ok = results.length > 0 && results.every((r) => r.invariant);
  const elapsedMs = Number((performance.now() - start).toFixed(2));

  if (asJson) {
    console.log(JSON.stringify({ ok, seed, check: checkMode, elapsedMs, results }, null, 2));
  } else {
    console.log(`[timing] check-determinism -> ${elapsedMs.toFixed(2)} ms`);
    console.log(`=== Determinism Gate (seed=${seed}, check=${checkMode}) ===`);
    for (const r of results) {
      const status = r.invariant ? 'OK' : 'DRIFT';
      console.log(`- [${status}] ${r.path}: sha256:${r.sha256}`);
    }
    console.log(`Result: ${ok ? 'PASS' : 'FAIL'} (${results.length} manifests)`);
  }

  if (!ok) {
    process.exit(1);
  }
}
