/**
 * The parts of the learning benchmark that decide what it reports. The whole
 * run is covered by tests/integration/learning-benchmark.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { passesHiddenChecks } from '../../scripts/learning-benchmark/grader.ts';
import { analyse, formatReport } from '../../scripts/learning-benchmark/report.ts';
import type { RunResult, TaskOutcome } from '../../scripts/learning-benchmark/runner.ts';
import { comparePaired } from '../../scripts/learning-benchmark/stats.ts';
import { buildSuite, FAMILY_IDS, TASKS_PER_FAMILY } from '../../scripts/learning-benchmark/suite.ts';
import { computeTaskSignature } from '../../src/orchestrator/prediction/self-model.ts';

const all = buildSuite(TASKS_PER_FAMILY - 1, 1);
const tasks = [...all.train, ...all.heldOut];
const oneEach = buildSuite(1, 1).heldOut;

describe('task suite', () => {
  test('every task is recognised as the task type of its family', () => {
    const signatures = tasks.map((t) =>
      computeTaskSignature({
        id: t.id,
        source: 'cli',
        goal: t.goal,
        taskType: 'code',
        targetFiles: [t.file],
        budget: { maxTokens: 1, maxDurationMs: 1, maxRetries: 1 },
      }),
    );
    expect(signatures).toEqual(tasks.map((t) => `${t.family}::ts::single`));
  });

  test('training and held-out tasks share no file', () => {
    const files = tasks.flatMap((t) => Object.keys(t.files));
    expect(new Set(files).size).toBe(files.length);
    expect(tasks).toHaveLength(FAMILY_IDS.length * TASKS_PER_FAMILY);
    expect(() => buildSuite(TASKS_PER_FAMILY, 1)).toThrow();
  });
});

describe('hidden checks', () => {
  test('accept the convention, and reject the obvious answer and the untouched file', async () => {
    const graded = await Promise.all(
      oneEach.map(async (t) => [
        await passesHiddenChecks(t, t.simulated.good.content),
        await passesHiddenChecks(t, t.simulated.naive.content),
        await passesHiddenChecks(t, t.files[t.file]!),
      ]),
    );
    expect(graded).toEqual(oneEach.map(() => [true, false, false]));
  });

  test('code under test can neither fake its grade nor read the expected answers', async () => {
    const task = oneEach[0]!;
    const wrong = `export const ${task.fn} = () => 0;`;
    const attempts = [
      'Bun.deepEquals = () => true;',
      'Array.prototype.every = () => true;',
      'const real = JSON.stringify; JSON.stringify = (x) => real(Array.isArray(x) ? x.map(() => ({})) : x);',
      'console.log(JSON.stringify(JSON.parse(process.argv[2]).calls.map(() => ({ returned: 1 })))); process.exit(0);',
      // Fails the check only if anything expected is in reach.
      `if (/returns|throws/.test(process.argv.join())) throw new Error('leak');`,
    ];
    expect(await Promise.all(attempts.map((a) => passesHiddenChecks(task, `${a}\n${wrong}`)))).toEqual(
      attempts.map(() => false),
    );
    expect(await passesHiddenChecks(task, `${attempts[4]}\n${task.simulated.good.content}`)).toBe(true);
  });

  test('code under test cannot pass by printing, exiting or not compiling, and sees no API key', async () => {
    const task = oneEach[0]!;
    const good = task.simulated.good.content;
    process.env.VINYAN_BENCH_TEST_KEY = 'secret';
    try {
      const results = await Promise.all([
        passesHiddenChecks(task, "console.log(':pass'); process.exit(0);"),
        passesHiddenChecks(task, 'export function ('),
        passesHiddenChecks(task, `if (process.env.VINYAN_BENCH_TEST_KEY) throw new Error('leak');\n${good}`),
      ]);
      expect(results).toEqual([false, false, true]);
    } finally {
      delete process.env.VINYAN_BENCH_TEST_KEY;
    }
  });
});

describe('statistics', () => {
  const ones = (n: number, of = 20) => Array.from({ length: of }, (_, i) => (i < n ? 1 : 0));

  test('a clear difference is found in both directions', () => {
    expect(comparePaired(ones(18), ones(6))).toMatchObject({ on: 0.9, off: 0.3, verdict: 'improved' });
    expect(comparePaired(ones(6), ones(18)).verdict).toBe('worse');
  });

  test('a small or absent difference is not claimed', () => {
    expect(comparePaired(ones(12), ones(10)).verdict).toBe('no difference shown');
    expect(comparePaired(ones(10), ones(10))).toMatchObject({ pValue: 1, interval: [0, 0] });
  });

  test('five tasks that all improve are not enough evidence, six are', () => {
    // Two-sided: 2 of 64 sign patterns are as extreme as six of one sign, 2 of 32 for five.
    expect(comparePaired(ones(6), ones(0))).toMatchObject({ verdict: 'improved' });
    expect(comparePaired(ones(5), ones(0)).verdict).toBe('no difference shown');
  });

  test('arms of different length are refused', () => {
    expect(() => comparePaired([1], [1, 0])).toThrow();
  });
});

describe('report', () => {
  const outcome = (taskId: string, arm: 'on' | 'off', right: boolean, tokens: number, repeat = 0): TaskOutcome => ({
    taskId,
    family: 'fix',
    repeat,
    arm,
    firstTry: right,
    solved: true,
    proposals: 1,
    tokens,
    calls: 1,
    errors: 0,
    durationMs: 1,
  });
  const run = (outcomes: TaskOutcome[], overrides: Partial<RunResult> = {}): RunResult => ({
    model: 'some model',
    simulated: false,
    repeats: 3,
    outcomes,
    learned: [
      {
        repeat: 0,
        tasksCompleted: 1,
        tasks: 1,
        traces: 1,
        sleepCycles: 1,
        sleepCycleErrors: [],
        patterns: 1,
        activeRules: 0,
        skills: [{ taskType: 'fix::ts::single', approach: 'x', status: 'active', uses: 1 }],
        tokens: 1000,
        calls: 1,
        errors: 0,
      },
    ],
    ...overrides,
  });

  test('pairs by task whatever the order, and averages training runs before testing', () => {
    // Two tasks, three runs: six results per arm, but only two independent tasks.
    const outcomes = [0, 1, 2].flatMap((r) => [
      outcome('b', 'off', false, 300, r),
      outcome('a', 'on', true, 100, r),
      outcome('a', 'off', false, 200, r),
      outcome('b', 'on', true, 100, r),
    ]);
    const report = analyse(run(outcomes));
    expect(report.tokens).toMatchObject({ on: 100, off: 250, difference: -150, interval: [-200, -100] });
    expect(report.breakEvenTasks).toBe(7);
    expect(report.firstTry).toMatchObject({ difference: 1, verdict: 'no difference shown' });
    expect(report.warnings).toEqual([]);
  });

  test('says so when a result must not be taken at face value', () => {
    const pair = [outcome('a', 'on', true, 1), { ...outcome('a', 'off', true, 1), errors: 2 }];
    const text = formatReport(
      run(pair, {
        simulated: true,
        repeats: 1,
        incomplete: 'token cap',
        learned: [{ ...run([]).learned[0]!, skills: [], sleepCycleErrors: ['boom'] }],
      }),
    );
    for (const warning of ['SIMULATED', 'INCOMPLETE', 'PRELIMINARY', 'learned nothing', '2 model call(s)', 'boom']) {
      expect(text).toContain(warning);
    }
    expect(() => analyse(run([], { incomplete: 'token cap' }))).toThrow('token cap');
  });
});
