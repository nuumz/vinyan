/**
 * Paired statistics for the learning benchmark. Both arms solve the same tasks,
 * so everything works on one difference (on minus off) per task.
 */

export type Verdict = 'improved' | 'worse' | 'no difference shown';

export interface Comparison {
  on: number;
  off: number;
  /** Mean of on minus off. */
  difference: number;
  /** 95% bootstrap interval of the difference. */
  interval: [number, number];
  /** Two-sided sign-flip permutation test. */
  pValue: number;
  verdict: Verdict;
}

/** Small seeded generator (mulberry32), so a report can be reproduced. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic number in [0, 1) for a label, independent of call order. */
export function randomFor(label: string): number {
  let hash = 2166136261;
  for (let i = 0; i < label.length; i++) hash = Math.imul(hash ^ label.charCodeAt(i), 16777619);
  return seededRandom(hash)();
}

export const mean = (values: number[]) =>
  values.length === 0 ? Number.NaN : values.reduce((a, b) => a + b, 0) / values.length;

const SAMPLES = 10_000;
const ALPHA = 0.05;

/** `on[i]` and `off[i]` belong to the same task. Higher is better. */
export function comparePaired(on: number[], off: number[], seed = 1): Comparison {
  if (on.length !== off.length || on.length === 0) throw new Error('need the same, non-zero number of results per arm');
  const differences = on.map((value, i) => value - off[i]!);
  const difference = mean(differences);
  const random = seededRandom(seed);

  let asExtreme = 0;
  const resampled: number[] = [];
  for (let s = 0; s < SAMPLES; s++) {
    let flipped = 0;
    let drawn = 0;
    for (const d of differences) {
      flipped += random() < 0.5 ? d : -d;
      drawn += differences[Math.floor(random() * differences.length)]!;
    }
    // The tolerance keeps rounding from breaking ties with the observed value.
    if (Math.abs(flipped / differences.length) >= Math.abs(difference) - 1e-12) asExtreme++;
    resampled.push(drawn / differences.length);
  }
  resampled.sort((a, b) => a - b);
  const pValue = (asExtreme + 1) / (SAMPLES + 1);
  return {
    on: mean(on),
    off: mean(off),
    difference,
    interval: [resampled[Math.floor(SAMPLES * 0.025)]!, resampled[Math.ceil(SAMPLES * 0.975) - 1]!],
    pValue,
    verdict: pValue >= ALPHA ? 'no difference shown' : difference > 0 ? 'improved' : 'worse',
  };
}
