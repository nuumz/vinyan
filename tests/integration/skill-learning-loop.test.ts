/**
 * Skill learning loop, end to end through the production wiring:
 * traces → sleep cycle → skill on trial → task prompt → verified outcome → active.
 *
 * Only the LLM and the oracle verdict are scripted; signatures, lookup, prompt
 * assembly, outcome recording and persistence are the real ones.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OracleVerdict } from '../../src/core/types.ts';
import type { TraceStore } from '../../src/db/trace-store.ts';
import type { OracleGate } from '../../src/orchestrator/core-loop.ts';
import { createOrchestrator } from '../../src/orchestrator/factory.ts';
import { createMockProvider } from '../../src/orchestrator/llm/mock-provider.ts';
import { LLMProviderRegistry } from '../../src/orchestrator/llm/provider-registry.ts';
import { computeTaskSignature } from '../../src/orchestrator/prediction/self-model.ts';
import type { ExecutionTrace, TaskInput } from '../../src/orchestrator/types.ts';

const WINNER = 'validate session token before reading user record';
const RUNNER_UP = 'wrap everything inside large try catch block';
const WORST = 'delete failing branch entirely';

const EDIT = JSON.stringify({
  proposedMutations: [{ file: 'src/foo.ts', content: 'export const x = 2;\n', explanation: 'changed value' }],
  proposedToolCalls: [],
  uncertainties: [],
});
const NO_EDIT = JSON.stringify({ proposedMutations: [], proposedToolCalls: [], uncertainties: [] });

let workspace: string;
/** Verdict per oracle-gate call; the last one repeats. */
let verdicts: boolean[];
let reply: string;
let prompts: string[];

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'vinyan-skill-loop-'));
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(join(workspace, 'src', 'foo.ts'), 'export const x = 1;\n');
  verdicts = [true];
  reply = EDIT;
  prompts = [];
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

function task(overrides?: Partial<TaskInput>): TaskInput {
  return {
    id: `task-${Math.random().toString(36).slice(2)}`,
    source: 'cli',
    goal: 'Fix the exported value',
    taskType: 'code',
    targetFiles: ['src/foo.ts'],
    constraints: ['MIN_ROUTING_LEVEL:1'],
    budget: { maxTokens: 10_000, maxDurationMs: 20_000, maxRetries: 1 },
    ...overrides,
  };
}

function start() {
  const registry = new LLMProviderRegistry();
  for (const tier of ['fast', 'balanced', 'powerful'] as const) {
    const provider = createMockProvider({ id: `mock/${tier}`, tier });
    const generate = provider.generate.bind(provider);
    provider.generate = async (request) => {
      prompts.push(`${request.systemPrompt}\n${request.userPrompt}`);
      return { ...(await generate(request)), content: reply };
    };
    registry.register(provider);
  }
  const oracleGate: OracleGate = {
    verify: async () => {
      const passed = verdicts.length > 1 ? verdicts.shift()! : verdicts[0]!;
      const verdict: OracleVerdict = {
        verified: passed,
        type: 'known',
        confidence: 1,
        evidence: [],
        fileHashes: {},
        durationMs: 1,
        ...(passed ? {} : { reason: 'scripted failure' }),
      };
      return { passed, verdicts: { type: verdict }, ...(passed ? {} : { reason: 'scripted failure' }) };
    },
  };
  const o = createOrchestrator({
    workspace,
    registry,
    oracleGate,
    useSubprocess: false,
    watchWorkspace: false,
    workerBootstrapPolicy: 'grandfather',
  });
  return { ...o, skills: o.skillStore!, sleep: o.sleepCycleRunner!, traces: o.traceStore! };
}

const SIGNATURE = computeTaskSignature(task());

function seed(traces: TraceStore, approach: string, quality: number, signature = SIGNATURE, count = 20) {
  for (let i = 0; i < count; i++) {
    const id = `${signature}-${approach}-${i}-${Math.random().toString(36).slice(2)}`;
    traces.insert({
      id,
      taskId: id,
      sessionId: `s-${i % 5}`,
      timestamp: Date.now(),
      routingLevel: 1,
      taskTypeSignature: signature,
      approach,
      oracleVerdicts: { type: true },
      modelUsed: 'mock',
      tokensConsumed: 1,
      durationMs: 1,
      outcome: 'success',
      affectedFiles: ['src/foo.ts'],
      riskScore: 0.1,
      qualityScore: {
        architecturalCompliance: quality,
        efficiency: quality,
        composite: quality,
        dimensionsAvailable: 2,
        phase: 'basic',
      },
    } as ExecutionTrace);
  }
}

/** Experience in which WINNER beats RUNNER_UP, which beats WORST. */
function seedExperience(traces: TraceStore) {
  seed(traces, WINNER, 0.95);
  seed(traces, RUNNER_UP, 0.6);
  seed(traces, WORST, 0.2);
  for (const other of ['a', 'b', 'c', 'd', 'e']) seed(traces, `routine ${other}`, 0.7, `other::${other}::single`, 10);
}

/** Runs the sleep cycle over fresh experience and returns the skill it learned. */
async function learn(o: ReturnType<typeof start>) {
  seedExperience(o.traces);
  await o.sleep.run();
  const skill = o.skills.findBySignature(SIGNATURE);
  if (!skill) throw new Error('sleep cycle created no skill');
  return skill;
}

/** Puts the learned skill in a given state, keeping everything else the sleep cycle stored. */
async function learnAs(o: ReturnType<typeof start>, status: 'probation' | 'active', remaining: number) {
  await learn(o);
  o.skills.updateStatus(SIGNATURE, status, remaining);
}

const current = (o: ReturnType<typeof start>) => o.skills.findBySignature(SIGNATURE)!;
const promptText = () => prompts.join('\n');

describe('skill learning loop', () => {
  test('a skill learned from traces is tried on the next task of that type, then trusted', async () => {
    const o = start();
    expect(await learn(o)).toMatchObject({ approach: WINNER, status: 'probation', probationRemaining: 10 });

    await o.executeTask(task());
    expect(promptText()).toContain(WINNER);
    expect(promptText()).not.toContain(`Proven approach: ${WINNER}`);
    expect(current(o)).toMatchObject({ status: 'probation', probationRemaining: 9, usageCount: 1 });

    for (let i = 0; i < 9; i++) await o.executeTask(task());
    expect(current(o)).toMatchObject({ status: 'active', probationRemaining: 0, usageCount: 10 });

    prompts = [];
    await o.executeTask(task());
    expect(promptText()).toContain(`Proven approach: ${WINNER}`);
  });

  test('mining the same experience again keeps the trust a skill has earned', async () => {
    const o = start();
    await learnAs(o, 'probation', 4);
    await learn(o);
    expect(current(o)).toMatchObject({ approach: WINNER, status: 'probation', probationRemaining: 4 });
  });

  test('an active skill whose files changed goes back on trial, and one verified use restores it', async () => {
    const o = start();
    await learnAs(o, 'active', 0);
    writeFileSync(join(workspace, 'src', 'foo.ts'), 'export const x = 99;\n');

    await o.executeTask(task());
    expect(promptText()).toContain(WINNER);
    expect(promptText()).not.toContain(`Proven approach: ${WINNER}`);
    expect(current(o).status).toBe('active');

    prompts = [];
    await o.executeTask(task());
    expect(promptText()).toContain(`Proven approach: ${WINNER}`);
  });

  test('the sleep cycle puts a stale active skill on trial instead of discarding it', async () => {
    const o = start();
    await learnAs(o, 'active', 0);
    writeFileSync(join(workspace, 'src', 'foo.ts'), 'export const x = 99;\n');
    await learn(o);
    expect(current(o)).toMatchObject({ status: 'probation', probationRemaining: 1 });
  });

  test('an attempt without the skill earns it nothing after the attempt with it failed', async () => {
    const o = start();
    await learnAs(o, 'probation', 5);
    verdicts = [false, true];
    // Two attempts at L1: the first uses the skill and fails, the second does not use it.
    const result = await o.executeTask(task({ budget: { maxTokens: 10_000, maxDurationMs: 20_000, maxRetries: 2 } }));
    expect(result.status).toBe('completed');
    expect(current(o)).toMatchObject({ status: 'demoted', usageCount: 1 });
  });

  test('a retry is not told that the skill which just failed is proven', async () => {
    const o = start();
    await learnAs(o, 'active', 0);
    verdicts = [false, true];
    await o.executeTask(task({ budget: { maxTokens: 10_000, maxDurationMs: 20_000, maxRetries: 2 } }));
    const attempts = prompts.filter((p) => p.includes(WINNER));
    expect(attempts[0]).toContain('proven approach(es)');
    expect(attempts.slice(1).filter((p) => p.includes('[SKILL HINTS]'))).toEqual([]);
  });

  test('an unrelated task is not shown the skill', async () => {
    const o = start();
    await learnAs(o, 'active', 0);
    writeFileSync(join(workspace, 'src', 'readme.md'), '# Readme\n');
    await o.executeTask(task({ goal: 'Explain the readme', targetFiles: ['src/readme.md'] }));
    expect(prompts.length).toBeGreaterThan(0);
    expect(promptText()).not.toContain(WINNER);
  });

  test('a run that changed nothing is not evidence that the skill works', async () => {
    const o = start();
    await learnAs(o, 'probation', 5);
    reply = NO_EDIT;
    await o.executeTask(task());
    expect(promptText()).toContain(WINNER);
    expect(current(o)).toMatchObject({ status: 'probation', probationRemaining: 5 });
  });

  test('a change that could not be committed counts against the skill', async () => {
    const o = start();
    await learnAs(o, 'active', 0);
    // src/foo.ts is a file, so nothing can be written beneath it.
    reply = EDIT.replace('src/foo.ts', 'src/foo.ts/nested.ts');
    const result = await o.executeTask(task());
    expect(result.status).toBe('failed');
    expect(current(o).status).toBe('demoted');
  });

  test('traces that recorded no approach do not become a skill', async () => {
    const o = start();
    // More traces than WINNER has, so it would be picked on confidence.
    seed(o.traces, '', 0.99, SIGNATURE, 60);
    seedExperience(o.traces);
    await o.sleep.run();
    expect(current(o).approach).toBe(WINNER);
  });
});
