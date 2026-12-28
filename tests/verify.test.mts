import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createSeededRng, forall } from '../src/verify.mts';

test('createSeededRng is deterministic for the same seed', () => {
  const a = createSeededRng(42);
  const b = createSeededRng(42);
  assert.deepEqual(
    [a.nextUint32(), a.nextUint32(), a.intInRange(-10, 10)],
    [b.nextUint32(), b.nextUint32(), b.intInRange(-10, 10)],
  );
});

test('forall passes valid invariant across 500 trials', () => {
  const res = forall(
    { name: '64B-stride-alignment', seed: 1337, trials: 500 },
    (rng) => rng.intInRange(1, 8192),
    (w) => ((Math.ceil((w * 4) / 64) * 64) & 63) === 0,
  );
  assert.equal(res.ok, true);
  assert.equal(res.completedTrials, 500);
  assert.equal(res.counterexample, undefined);
});

test('forall reports deterministic counterexample on first failure', () => {
  const r1 = forall(
    { name: 'less-than-100', seed: 7, trials: 500 },
    (rng) => rng.intInRange(0, 150),
    (n) => n < 100,
  );
  const r2 = forall(
    { name: 'less-than-100', seed: 7, trials: 500 },
    (rng) => rng.intInRange(0, 150),
    (n) => n < 100,
  );
  assert.equal(r1.ok, false);
  assert.equal(r1.counterexample, r2.counterexample);
  assert.ok((r1.counterexample as number) >= 100);
});

test('forall captures thrown errors with counterexample', () => {
  const res = forall(
    { name: 'no-zero', seed: 1, trials: 50 },
    (_rng, trial) => trial === 3 ? 0 : trial + 1,
    (n) => {
      if (n === 0) throw new RangeError('division by zero');
      return true;
    },
  );
  assert.equal(res.ok, false);
  assert.equal(res.counterexample, 0);
  assert.equal(res.error, 'division by zero');
});
