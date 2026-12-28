/**
 * @file src/affine-horner.mts
 * @description O(N) / O(1)-space Horner shift-and-add invariant, O(1) delta
 * updates, O(log N) parallel chunk combine, and O(1) arithmetic-progression
 * closed form (using BigInt for exactness and uint64 wrapping for C11 kernels).
 *
 * Non-cryptographic linear invariant — never use as a replacement for SHA-256.
 * Zero dependencies, zero `node:*`, `erasableSyntaxOnly: true`.
 */
const MASK_64 = (1n << 64n) - 1n;

/**
 * Exact O(N) time, O(1) space computation of:
 *   a[n-1] + sum_{i=0}^{n-2} 2^(n-2-i) * a[i]
 */
export function leonardoMixFast(row: readonly bigint[]): bigint {
  if (row.length === 0) return 0n;
  if (row.length === 1) return row[0];
  let acc = 0n;
  for (let i = 0; i < row.length - 1; i++) {
    acc = (acc << 1n) + row[i];
  }
  return acc + row[row.length - 1];
}

/**
 * Wrapping uint64 (mod 2^64) variant safe for arbitrarily long streams in C11
 * / ring-buffer selftests without unbounded BigInt growth.
 */
export function leonardoMixMod64(row: readonly bigint[]): bigint {
  if (row.length === 0) return 0n;
  if (row.length === 1) return row[0] & MASK_64;
  let acc = 0n;
  for (let i = 0; i < row.length - 1; i++) {
    acc = ((acc << 1n) + row[i]) & MASK_64;
  }
  return (acc + row[row.length - 1]) & MASK_64;
}

/**
 * O(1) incremental delta update when element `index` shifts by `delta`.
 */
export function leonardoMixDelta(
  currentTotal: bigint,
  length: number,
  index: number,
  delta: bigint,
): bigint {
  if (index < 0 || index >= length) {
    throw new RangeError(`index ${index} out of bounds for length ${length}`);
  }
  if (index === length - 1) {
    return currentTotal + delta;
  }
  return currentTotal + (delta << BigInt(length - 2 - index));
}

/**
 * O(1) associative merge of two adjacent prefix Horner sums (for parallel
 * O(log N) reduction across workers / SIMD lanes):
 *   combine(H_left, H_right, len_right) = H_left * 2^(len_right) + H_right
 */
export function hornerPrefixCombine(left: bigint, right: bigint, rightLength: number): bigint {
  if (rightLength < 0) {
    throw new RangeError(`rightLength must be >= 0, got ${rightLength}`);
  }
  return (left << BigInt(rightLength)) + right;
}

/**
 * O(1) closed form for arithmetic progressions a[i] = c + i * d (length n >= 1):
 *   (c + d) * 2^(n - 1) - d
 */
export function leonardoMixArithmetic(c: bigint, d: bigint, n: number): bigint {
  if (n <= 0) return 0n;
  if (n === 1) return c;
  return ((c + d) << BigInt(n - 1)) - d;
}

/**
 * Computes the O(N) prefix-offset array P[1..n-1] for broadcast-adding onto
 * immutable tail slices `a[k:]` with zero row-to-row dependencies.
 */
export function leonardoPrefixShifts(row: readonly bigint[]): bigint[] {
  const out: bigint[] = [];
  let p = 0n;
  for (let k = 0; k < row.length - 1; k++) {
    p = (p << 1n) + row[k];
    out.push(p);
  }
  return out;
}
