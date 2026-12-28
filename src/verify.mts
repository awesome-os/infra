/**
 * @file src/verify.mts
 * @description Zero-dependency deterministic property-based verifier (`forall`).
 * Gives AI coding agents instant mathematical counterexamples using a seeded
 * mulberry32 PRNG — zero `node:*`, zero npm deps, `erasableSyntaxOnly: true`.
 */
export interface SeededRng {
  nextUint32(): number;
  nextFloat(): number;
  intInRange(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
}

export interface ForallOptions {
  readonly name: string;
  readonly seed?: number;
  readonly trials?: number;
}

export interface ForallResult<T> {
  readonly ok: boolean;
  readonly name: string;
  readonly seed: number;
  readonly trials: number;
  readonly completedTrials: number;
  readonly elapsedMs: number;
  readonly counterexample?: T;
  readonly error?: string;
}

export function createSeededRng(seed: number): SeededRng {
  let state = seed >>> 0;
  const nextUint32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  return {
    nextUint32,
    nextFloat: () => nextUint32() / 0x100000000,
    intInRange: (min: number, max: number) => {
      const lo = Math.ceil(min);
      const hi = Math.floor(max);
      if (hi < lo) return lo;
      return lo + (nextUint32() % (hi - lo + 1));
    },
    pick: <T>(items: readonly T[]): T => {
      if (items.length === 0) throw new RangeError('Cannot pick from empty array');
      return items[nextUint32() % items.length];
    },
  };
}

/**
 * Evaluates a property predicate across `trials` deterministic generated inputs.
 * Returns immediately with the first failing `counterexample`.
 */
export function forall<T>(
  options: ForallOptions,
  gen: (rng: SeededRng, trial: number) => T,
  predicate: (value: T, trial: number) => boolean,
): ForallResult<T> {
  const seed = (options.seed ?? 0x5eed1234) >>> 0;
  const trials = Math.max(1, Math.floor(options.trials ?? 250));
  const rng = createSeededRng(seed);
  const t0 = performance.now();

  for (let i = 0; i < trials; i++) {
    const value = gen(rng, i);
    try {
      const passed = predicate(value, i);
      if (!passed) {
        return {
          ok: false,
          name: options.name,
          seed,
          trials,
          completedTrials: i + 1,
          elapsedMs: Number((performance.now() - t0).toFixed(3)),
          counterexample: value,
        };
      }
    } catch (err) {
      return {
        ok: false,
        name: options.name,
        seed,
        trials,
        completedTrials: i + 1,
        elapsedMs: Number((performance.now() - t0).toFixed(3)),
        counterexample: value,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    ok: true,
    name: options.name,
    seed,
    trials,
    completedTrials: trials,
    elapsedMs: Number((performance.now() - t0).toFixed(3)),
  };
}
