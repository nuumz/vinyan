/** Turns raw results into comparisons and a readable report. */
import type { RunResult, TaskOutcome } from './runner.ts';
import { type Comparison, comparePaired, mean } from './stats.ts';

/** Fewer training runs than this cannot tell learning from one lucky run. */
export const MIN_REPEATS = 3;

export interface Report {
  /**
   * The primary measure, fixed in advance: does the first change proposed meet
   * the hidden checks? A later one has seen the test output, which gives the
   * convention away with or without learning.
   */
  firstTry: Comparison;
  solved: Comparison;
  tokens: Comparison;
  proposals: Comparison;
  /** Mean first-try rate per family. */
  families: Array<{ family: string; on: number; off: number }>;
  trainingTokens: number;
  /** Tasks after which the tokens saved have paid for one training run. */
  breakEvenTasks?: number;
  warnings: string[];
}

/** One value per held-out task and arm, averaged over the training runs. */
function perTask(outcomes: TaskOutcome[], arm: 'on' | 'off', value: (o: TaskOutcome) => number): number[] {
  const byTask = new Map<string, number[]>();
  for (const o of outcomes) {
    if (o.arm !== arm) continue;
    byTask.set(o.taskId, [...(byTask.get(o.taskId) ?? []), value(o)]);
  }
  // Sorted, because the arms run in alternating order.
  return [...byTask].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, values]) => mean(values));
}

export function analyse(result: RunResult): Report {
  const { outcomes, learned } = result;
  if (outcomes.length === 0) throw new Error(`no held-out task was finished${why(result)}`);
  const compare = (value: (o: TaskOutcome) => number) =>
    comparePaired(perTask(outcomes, 'on', value), perTask(outcomes, 'off', value));

  const tokens = compare((o) => o.tokens);
  const trainingTokens = mean(learned.map((l) => l.tokens));
  const errors = [...outcomes, ...learned].reduce((sum, x) => sum + x.errors, 0);
  const warnings: string[] = [];
  if (result.simulated) {
    warnings.push('SIMULATED model: this shows that the benchmark works, and nothing about what learning is worth.');
  }
  if (result.incomplete) warnings.push(`INCOMPLETE: ${result.incomplete}. Do not draw a conclusion from it.`);
  if (result.repeats < MIN_REPEATS) {
    warnings.push(`PRELIMINARY: ${result.repeats} training run(s); at least ${MIN_REPEATS} are needed.`);
  }
  if (learned.some((l) => l.skills.every((s) => s.status === 'demoted') && l.activeRules === 0)) {
    warnings.push('A training run left no usable skill or rule, so "no difference" may mean "learned nothing".');
  }
  if (errors > 0) warnings.push(`${errors} model call(s) failed. Vinyan carries on, so they count as wrong answers.`);
  for (const error of learned.flatMap((l) => l.sleepCycleErrors)) warnings.push(`A sleep cycle failed: ${error}`);

  return {
    firstTry: compare((o) => Number(o.firstTry)),
    solved: compare((o) => Number(o.solved)),
    tokens,
    proposals: compare((o) => o.proposals),
    families: [...new Set(outcomes.map((o) => o.family))].map((family) => {
      const own = outcomes.filter((o) => o.family === family);
      const rate = (arm: 'on' | 'off') => mean(perTask(own, arm, (o) => Number(o.firstTry)));
      return { family, on: rate('on'), off: rate('off') };
    }),
    trainingTokens,
    ...(tokens.difference < 0 ? { breakEvenTasks: Math.ceil(trainingTokens / -tokens.difference) } : {}),
    warnings,
  };
}

const why = (result: RunResult) => (result.incomplete ? `: ${result.incomplete}` : '');
const percent = (x: number) => `${Math.round(x * 100)}%`;
const points = (x: number) => `${x > 0 ? '+' : ''}${Math.round(x * 100)}`;
const signed = (x: number) => `${x > 0 ? '+' : ''}${Number(x.toFixed(1)).toLocaleString('en-US')}`;
const plain = (x: number) => Number(x.toFixed(1)).toLocaleString('en-US');

export function formatReport(result: RunResult, report = analyse(result)): string {
  const { firstTry, families, learned } = { ...report, learned: result.learned };
  const row = (name: string, c: Comparison, value: (x: number) => string, delta: (x: number) => string) =>
    `| ${name} | ${value(c.on)} | ${value(c.off)} | ${delta(c.difference)} | ${delta(c.interval[0])} to ${delta(c.interval[1])} |`;
  const tasks = new Set(result.outcomes.map((o) => o.taskId)).size;
  return [
    `# Learning benchmark: ${result.model}`,
    '',
    ...report.warnings.map((w) => `> ${w}`),
    '',
    `**Verdict: ${firstTry.verdict}** (right on the first try, p = ${firstTry.pValue.toFixed(3)}, ${tasks} held-out tasks, ${result.repeats} training run(s))`,
    '',
    '| Measure | Learning on | Learning off | Difference | 95% interval |',
    '|---|---|---|---|---|',
    row('Right on the first try', firstTry, percent, points),
    row('Right in the end', report.solved, percent, points),
    row('Changes proposed per task', report.proposals, plain, signed),
    row('Tokens per task', report.tokens, plain, signed),
    '',
    `One training run used ${plain(report.trainingTokens)} tokens. ${
      report.breakEvenTasks
        ? `At the tokens saved per task it pays for itself after ${plain(report.breakEvenTasks)} tasks.`
        : 'Learning saved no tokens per task.'
    }`,
    '',
    '| Right on the first try, by family | On | Off |',
    '|---|---|---|',
    ...families.map((f) => `| ${f.family} | ${percent(f.on)} | ${percent(f.off)} |`),
    '',
    '## What was learned',
    '',
    ...learned.flatMap((l) => [
      `Training run ${l.repeat + 1}: ${l.tasksCompleted}/${l.tasks} tasks completed, ${l.traces} traces, ${l.sleepCycles} sleep cycles, ${l.patterns} patterns, ${l.activeRules} active rules, ${l.skills.length} skills`,
      ...l.skills.map((s) => `- ${s.taskType} (${s.status}, used ${s.uses}×): ${s.approach}`),
      '',
    ]),
  ].join('\n');
}
