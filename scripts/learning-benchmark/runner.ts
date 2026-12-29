/**
 * Runs the benchmark: train once per repeat, then solve the held-out tasks with
 * learning on and off.
 *
 * The arms differ in state, not in configuration. Both start from a copy of the
 * trained source tree; `on` keeps `.vinyan/`, where Vinyan stores all it has
 * learned (skills, rules, Persona souls, statistics), and `off` does not. So
 * every kind of learning is switched at once, with no switch in production code.
 *
 * Every held-out task gets its own fresh copy: tasks cannot influence each
 * other, and nothing learned during evaluation counts.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { OracleGate } from '../../src/orchestrator/core-loop.ts';
import { createOrchestrator, type Orchestrator } from '../../src/orchestrator/factory.ts';
import { clearIntentResolverCache } from '../../src/orchestrator/intent-resolver.ts';
import { OracleGateAdapter } from '../../src/orchestrator/oracle-gate-adapter.ts';
import { passesHiddenChecks } from './grader.ts';
import { type BenchModel, Meter } from './models.ts';
import type { BenchTask } from './suite.ts';

export interface RunOptions {
  /**
   * Usually one. The self-check passes several simulated models that train alike:
   * the first one trains, and every one is then evaluated on that same training.
   */
  models: [BenchModel, ...BenchModel[]];
  train: BenchTask[];
  heldOut: BenchTask[];
  /** Independent training runs. Each one is evaluated on all held-out tasks. */
  repeats: number;
  /** Stops the whole run once this many tokens are spent. */
  maxTokens?: number;
  /** Time limit of one task. */
  taskTimeoutMs?: number;
  onProgress?: (line: string) => void;
  /** Called with all results so far after each training run and each finished pair. */
  onResults?: (results: RunResult[]) => void;
}

export interface TaskOutcome {
  taskId: string;
  family: string;
  repeat: number;
  arm: 'on' | 'off';
  /** The first change proposed passes the hidden checks. */
  firstTry: boolean;
  /** The file left in the workspace passes the hidden checks. */
  solved: boolean;
  /** Changes sent to verification. */
  proposals: number;
  tokens: number;
  calls: number;
  errors: number;
  durationMs: number;
}

/** What a training run left behind. Tells "learned nothing" from "learned, but it did not help". */
export interface Learned {
  repeat: number;
  tasksCompleted: number;
  tasks: number;
  traces: number;
  sleepCycles: number;
  sleepCycleErrors: string[];
  patterns: number;
  activeRules: number;
  skills: Array<{ taskType: string; approach: string; status: string; uses: number }>;
  tokens: number;
  calls: number;
  errors: number;
}

export interface RunResult {
  model: string;
  simulated: boolean;
  repeats: number;
  outcomes: TaskOutcome[];
  learned: Learned[];
  /** Why the run ended early: the token cap, or an error. */
  incomplete?: string;
}

/**
 * Only the test oracle judges. With the type and dependency oracles also on, a
 * failing test next to a passing type check counts as a contradiction, which
 * escalates without recording the attempt as a failure, so there would be no
 * failed approach to learn from.
 */
const WORKSPACE_CONFIG = {
  oracles: {
    ast: { enabled: false },
    type: { enabled: false },
    dep: { enabled: false },
    test: { enabled: true, timeout_ms: 20_000 },
  },
};

function writeWorkspace(dir: string, tasks: BenchTask[]): void {
  const files: Record<string, string> = Object.assign({}, ...tasks.map((t) => t.files));
  files['vinyan.json'] = JSON.stringify(WORKSPACE_CONFIG, null, 2);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** An orchestrator on `workspace`, plus every change it sends to verification. */
function open(workspace: string, model: BenchModel, meter: Meter) {
  const proposals: Array<Array<{ file: string; content: string }>> = [];
  const oracles = new OracleGateAdapter(workspace);
  const oracleGate: OracleGate = {
    verify: (mutations, ...rest) => {
      if (mutations.length > 0) proposals.push(mutations);
      return oracles.verify(mutations, ...rest);
    },
  };
  const orchestrator = createOrchestrator({
    workspace,
    registry: meter.attach(model.createRegistry()),
    oracleGate,
    watchWorkspace: false,
    // A simulated model answers single-shot only, so it has no use for the agentic Worker.
    ...(model.simulated ? { useSubprocess: false } : {}),
  });
  return { orchestrator, proposals };
}

async function runTask(orchestrator: Orchestrator, task: BenchTask, id: string, options: RunOptions, meter: Meter) {
  const result = await orchestrator.executeTask({
    id,
    source: 'cli',
    goal: task.goal,
    taskType: 'code',
    targetFiles: [task.file],
    // L0 calls no model at all.
    constraints: ['MIN_ROUTING_LEVEL:1'],
    budget: { maxTokens: 50_000, maxDurationMs: options.taskTimeoutMs ?? 300_000, maxRetries: 2 },
  });
  // Vinyan survives a refused model call, so the outcome would look like a plain failure.
  if (meter.capReached) throw new Error(`token cap of ${options.maxTokens} reached`);
  return result;
}

/** Makes sleep cycles run one at a time and awaitable; Vinyan starts them without waiting. */
function trackSleepCycles(orchestrator: Orchestrator) {
  const runner = orchestrator.sleepCycleRunner;
  if (!runner) throw new Error('this configuration has no sleep cycle, so nothing can be learned');
  const run = runner.run.bind(runner);
  const errors: string[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  runner.run = () => {
    const next = queue.then(run);
    queue = next.catch((error) => errors.push(error instanceof Error ? error.message : String(error)));
    return next;
  };
  return { errors, settle: () => queue, runFinal: () => runner.run().catch(() => {}) };
}

async function train(workspace: string, repeat: number, options: RunOptions, meter: Meter): Promise<Learned> {
  const [model] = options.models;
  const { orchestrator } = open(workspace, model, meter);
  const before = meter.snapshot();
  let tasksCompleted = 0;
  try {
    const cycles = trackSleepCycles(orchestrator);
    for (const task of options.train) {
      model.startTask(task, 'train', repeat);
      const result = await runTask(orchestrator, task, `train-${repeat}-${task.id}`, options, meter);
      if (result.status === 'completed') tasksCompleted++;
      await cycles.settle();
    }
    // A reflection still running belongs to this training, both what it costs and what it teaches.
    await meter.settle();
    await cycles.runFinal();
    await meter.settle();
    const { skillStore, ruleStore, patternStore, traceStore } = orchestrator;
    const skills = (['active', 'probation', 'demoted'] as const).flatMap((s) => skillStore?.findByStatus(s) ?? []);
    return {
      repeat,
      tasksCompleted,
      tasks: options.train.length,
      traces: traceStore?.count() ?? 0,
      sleepCycles: patternStore?.countCycleRuns() ?? 0,
      sleepCycleErrors: cycles.errors,
      patterns: patternStore?.count() ?? 0,
      activeRules: ruleStore?.countByStatus('active') ?? 0,
      skills: skills.map((s) => ({
        taskType: s.taskSignature,
        approach: s.approach,
        status: s.status,
        uses: s.usageCount,
      })),
      ...meter.since(before),
    };
  } finally {
    await orchestrator.close();
  }
}

async function evaluate(
  model: BenchModel,
  trained: string,
  workspace: string,
  task: BenchTask,
  arm: 'on' | 'off',
  repeat: number,
  options: RunOptions,
  meter: Meter,
): Promise<TaskOutcome> {
  cpSync(trained, workspace, { recursive: true, filter: (path) => arm === 'on' || basename(path) !== '.vinyan' });
  // Keyed by content, not by workspace: one arm could reuse the other's model answers.
  clearIntentResolverCache();
  const { orchestrator, proposals } = open(workspace, model, meter);
  const before = meter.snapshot();
  const start = performance.now();
  try {
    model.startTask(task, arm, repeat);
    await runTask(orchestrator, task, `${arm}-${repeat}-${task.id}`, options, meter);
    const durationMs = performance.now() - start;
    await meter.settle();
    const first = proposals[0]?.find((m) => resolve(workspace, m.file) === join(workspace, task.file))?.content;
    const last = readFileSync(join(workspace, task.file), 'utf8');
    return {
      taskId: task.id,
      family: task.family,
      repeat,
      arm,
      firstTry: first !== undefined && (await passesHiddenChecks(task, first)),
      solved: await passesHiddenChecks(task, last),
      proposals: proposals.length,
      ...meter.since(before),
      durationMs,
    };
  } finally {
    await orchestrator.close();
    rmSync(workspace, { recursive: true, force: true });
  }
}

/**
 * Returns one result per model. If the run ends early, by the token cap or by an
 * error, the results so far are returned and marked: they may have cost money.
 */
export async function runBenchmark(options: RunOptions): Promise<RunResult[]> {
  const { models, train: training, heldOut, repeats, onProgress = () => {}, onResults = () => {} } = options;
  const meter = new Meter(options.maxTokens);
  const root = mkdtempSync(join(tmpdir(), 'vinyan-learning-benchmark-'));
  const learned: Learned[] = [];
  const results: RunResult[] = models.map((model) => ({
    model: model.label,
    simulated: model.simulated,
    repeats,
    outcomes: [],
    learned,
  }));
  try {
    for (let repeat = 0; repeat < repeats; repeat++) {
      const trained = join(root, `trained-${repeat}`);
      writeWorkspace(trained, [...training, ...heldOut]);
      onProgress(`repeat ${repeat + 1}/${repeats}: training on ${training.length} tasks`);
      learned.push(await train(trained, repeat, options, meter));
      onResults(results);
      for (const [m, model] of models.entries()) {
        onProgress(`repeat ${repeat + 1}/${repeats}: ${heldOut.length} held-out tasks, on and off, ${model.label}`);
        for (const [i, task] of heldOut.entries()) {
          // Alternate the order, so a provider that slows down affects both arms alike.
          const arms = (i + repeat) % 2 === 0 ? (['on', 'off'] as const) : (['off', 'on'] as const);
          const pair: TaskOutcome[] = [];
          for (const arm of arms) {
            const workspace = join(root, `${m}-${arm}-${repeat}-${i}`);
            pair.push(await evaluate(model, trained, workspace, task, arm, repeat, options, meter));
          }
          // Only whole pairs count.
          results[m]!.outcomes.push(...pair);
          onResults(results);
        }
      }
      rmSync(trained, { recursive: true, force: true });
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    for (const result of results) result.incomplete = reason;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return results;
}
