import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  leonardoMixFast,
  leonardoMixMod64,
  leonardoMixDelta,
  hornerPrefixCombine,
  leonardoMixArithmetic,
  leonardoPrefixShifts,
} from '../src/affine-horner.mts';
import { forall } from '../src/verify.mts';

/** Reference O(N^2) loop for equivalence proofs. */
function leonardoMixNaive(initial: readonly bigint[]): bigint {
  if (initial.length === 0) return 0n;
  let row = [...initial];
  while (row.length > 1) {
    const first = row[0];
    row = row.slice(1).map((x) => first + x);
  }
  return row[0];
}

test('known examples match Table 1 (123), Table 2 (255), and sensitivity test (119 / 63)', () => {
  assert.equal(leonardoMixFast([3n, 4n, 5n, 5n, 6n, 7n]), 123n);
  assert.equal(leonardoMixFast([3n, 4n, 5n, 3n, 6n, 7n]), 119n);
  assert.equal(leonardoMixFast([1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n]), 255n);
  assert.equal(leonardoMixArithmetic(1n, 1n, 8), 255n);
  assert.equal(leonardoMixArithmetic(3n, 1n, 5), 63n);
});

test('forall: O(N) leonardoMixFast === naive O(N^2) across 500 seeded trials', () => {
  const res = forall(
    { name: 'horner-equiv-naive', seed: 20261228, trials: 500 },
    (rng) => {
      const len = rng.intInRange(1, 20);
      return Array.from({ length: len }, () => BigInt(rng.intInRange(-50, 50)));
    },
    (row) => leonardoMixFast(row) === leonardoMixNaive(row),
  );
  assert.equal(res.ok, true, `Counterexample: ${JSON.stringify(res.counterexample?.map(String))}`);
});

test('forall: O(1) leonardoMixDelta matches full recomputation across 500 seeded trials', () => {
  const res = forall(
    { name: 'delta-equiv-recompute', seed: 42, trials: 500 },
    (rng) => {
      const len = rng.intInRange(1, 24);
      const row = Array.from({ length: len }, () => BigInt(rng.intInRange(-100, 100)));
      const idx = rng.intInRange(0, len - 1);
      const delta = BigInt(rng.intInRange(-50, 50));
      return { row, idx, delta };
    },
    ({ row, idx, delta }) => {
      const base = leonardoMixFast(row);
      const next = [...row];
      next[idx] = next[idx] + delta;
      return leonardoMixDelta(base, row.length, idx, delta) === leonardoMixFast(next);
    },
  );
  assert.equal(res.ok, true);
});

test('forall: O(1) arithmetic closed form and parallel chunk combine hold across 500 trials', () => {
  const arith = forall(
    { name: 'arithmetic-closed-form', seed: 99, trials: 500 },
    (rng) => ({
      c: BigInt(rng.intInRange(-20, 20)),
      d: BigInt(rng.intInRange(-10, 10)),
      n: rng.intInRange(1, 30),
    }),
    ({ c, d, n }) => {
      const seq = Array.from({ length: n }, (_, i) => c + BigInt(i) * d);
      return leonardoMixArithmetic(c, d, n) === leonardoMixFast(seq);
    },
  );
  assert.equal(arith.ok, true);

  const combine = forall(
    { name: 'parallel-chunk-combine', seed: 777, trials: 500 },
    (rng) => {
      const leftLen = rng.intInRange(1, 16);
      const rightLen = rng.intInRange(1, 16);
      const left = Array.from({ length: leftLen }, () => BigInt(rng.intInRange(0, 100)));
      const right = Array.from({ length: rightLen }, () => BigInt(rng.intInRange(0, 100)));
      return { left, right };
    },
    ({ left, right }) => {
      const prefixOf = (xs: bigint[]) => xs.reduce((acc, x) => (acc << 1n) + x, 0n);
      return hornerPrefixCombine(prefixOf(left), prefixOf(right), right.length) === prefixOf([...left, ...right]);
    },
  );
  assert.equal(combine.ok, true);
});

test('leonardoPrefixShifts and leonardoMixMod64 stay bounded and exact', () => {
  assert.deepEqual(leonardoPrefixShifts([3n, 4n, 5n, 5n, 6n, 7n]), [3n, 10n, 25n, 55n, 116n]);
  const big = Array.from({ length: 200 }, (_, i) => BigInt(i + 1));
  const m = leonardoMixMod64(big);
  assert.ok(m >= 0n && m < (1n << 64n));
});
