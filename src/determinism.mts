/**
 * @file src/determinism.mts
 * @description Zero-dependency cross-host determinism helpers:
 *   - `stripVolatileFields(obj, keys?)` — recursively removes wall-clock/volatile fields
 *   - `canonicalizeJson(value)` — recursively sorts object keys for locale-independent JSON
 *   - `hashCanonicalJson(value, keys?)` — SHA-256 hex digest of volatile-stripped canonical JSON
 *
 * Zero npm dependencies, erasableSyntaxOnly TypeScript (.mts).
 */
import { createHash } from 'node:crypto';

export const DEFAULT_VOLATILE_KEYS: readonly string[] = Object.freeze([
  'generatedAt',
  'timestamp',
  'mtime',
  'updatedAt',
]);

function compareKeys(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Recursively strips volatile keys (e.g., `generatedAt`, `timestamp`, `mtime`, `updatedAt`)
 * from plain objects and arrays of objects without mutating the input.
 */
export function stripVolatileFields(
  value: unknown,
  keys: readonly string[] = DEFAULT_VOLATILE_KEYS,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripVolatileFields(item, keys));
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const drop = new Set(keys);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (drop.has(key)) continue;
    out[key] = stripVolatileFields(value[key], keys);
  }
  return out;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortKeysDeep(item));
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  const sortedKeys = Object.keys(value).sort(compareKeys);
  for (const key of sortedKeys) {
    const entry = value[key];
    if (entry === undefined) continue;
    out[key] = sortKeysDeep(entry);
  }
  return out;
}

/**
 * Serializes a JSON-compatible value with recursively sorted object keys
 * using locale-independent UTF-16 code-unit order.
 */
export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

/**
 * Returns the SHA-256 hex digest of a value after stripping volatile fields
 * and canonicalizing object key order.
 */
export function hashCanonicalJson(
  value: unknown,
  keys: readonly string[] = DEFAULT_VOLATILE_KEYS,
): string {
  const cleaned = stripVolatileFields(value, keys);
  const canonical = canonicalizeJson(cleaned);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
