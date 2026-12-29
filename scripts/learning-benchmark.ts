#!/usr/bin/env bun
/**
 * Does Vinyan do better on new tasks because of what it learned on earlier ones?
 * See docs/guides/learning-benchmark.md.
 *
 *   bun run bench:learning                                      self-check, simulated models, free
 *   bun run bench:learning --real --max-tokens N --out DIR      real models, costs money
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { type Behaviour, createRealModel, createSimulatedModel } from './learning-benchmark/models.ts';
import { analyse, formatReport, MIN_REPEATS } from './learning-benchmark/report.ts';
import { type RunResult, runBenchmark } from './learning-benchmark/runner.ts';
import type { Verdict } from './learning-benchmark/stats.ts';
import { buildSuite, FAMILY_IDS } from './learning-benchmark/suite.ts';

/** What the benchmark has to say about each simulated model to be trusted. */
const EXPECTED: Record<Behaviour, Verdict> = {
  follows: 'improved',
  ignores: 'no difference shown',
  misled: 'worse',
};

const { values } = parseArgs({
  options: {
    real: { type: 'boolean', default: false },
    'max-tokens': { type: 'string' },
    repeats: { type: 'string' },
    train: { type: 'string' },
    'held-out': { type: 'string' },
    out: { type: 'string' },
  },
});

function count(name: 'max-tokens' | 'repeats' | 'train' | 'held-out', fallback?: number): number {
  const value = values[name] === undefined ? fallback : Number(values[name]);
  if (value === undefined || !Number.isInteger(value) || value < 1) {
    console.error(`--${name} needs a whole number above 0`);
    process.exit(2);
  }
  return value;
}

const { real } = values;
const behaviours = Object.keys(EXPECTED) as Behaviour[];
const repeats = count('repeats', real ? MIN_REPEATS : 1);
const suite = buildSuite(count('train', real ? 25 : 10), count('held-out', real ? 8 : 4));
const maxTokens = real ? count('max-tokens') : undefined;
if (real && !values.out) {
  console.error('--real needs --out, so that results you paid for are kept');
  process.exit(2);
}

const nameOf = (i: number) => (real ? 'real' : behaviours[i]!);

/** Saved as the run goes, so that stopping it does not lose what was paid for. */
function saveResults(results: RunResult[]): void {
  const { out } = values;
  if (!out) return;
  mkdirSync(out, { recursive: true });
  for (const [i, result] of results.entries()) {
    writeFileSync(join(out, `${nameOf(i)}.json`), JSON.stringify(result, null, 2));
  }
}
// Fails now rather than after the first paid training run.
if (values.out) mkdirSync(values.out, { recursive: true });

// Vinyan logs to stdout; keep that for the report.
const print = console.log;
console.log = console.error;
console.info = console.error;

print(
  `${repeats} training run(s) of ${suite.train.length} tasks, then ${suite.heldOut.length} held-out tasks with learning on and off (${FAMILY_IDS.length} task types).`,
);
const results = await runBenchmark({
  models: real
    ? [createRealModel()]
    : [createSimulatedModel('follows'), createSimulatedModel('ignores'), createSimulatedModel('misled')],
  ...suite,
  repeats,
  maxTokens,
  onProgress: print,
  onResults: saveResults,
});
saveResults(results);

let ok = results.every((r) => !r.incomplete);
for (const [i, result] of results.entries()) {
  const report = analyse(result);
  const text = formatReport(result, report);
  if (values.out) writeFileSync(join(values.out, `${nameOf(i)}.md`), text);
  if (real) {
    print(`\n${text}`);
    continue;
  }
  const { verdict, on, off } = report.firstTry;
  const expected = EXPECTED[behaviours[i]!];
  if (verdict !== expected) ok = false;
  print(
    `${verdict === expected ? 'ok  ' : 'FAIL'} ${result.model}: ${verdict} (first try right: ${Math.round(on * 100)}% on, ${Math.round(off * 100)}% off), expected: ${expected}`,
  );
}
if (values.out) print(`Reports written to ${resolve(values.out)}`);
if (!real) print(ok ? 'The benchmark works. This says nothing about what learning is worth.' : 'Do not trust it.');
process.exit(ok ? 0 : 1);
