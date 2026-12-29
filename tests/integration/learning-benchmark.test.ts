/**
 * The learning benchmark end to end: simulated models, everything else real
 * (test oracle, traces, sleep cycle, skills, prompts, hidden checks).
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { type BenchModel, createSimulatedModel, type Phase } from '../../scripts/learning-benchmark/models.ts';
import { type RunResult, runBenchmark } from '../../scripts/learning-benchmark/runner.ts';
import { type BenchTask, buildSuite, FAMILY_IDS } from '../../scripts/learning-benchmark/suite.ts';
import { clearRateLimits } from '../../src/orchestrator/agent-context/soul-significance-gate.ts';

/** Prompts that show how a task is meant to be solved, by phase, and the first prompt of each task. */
const taught: Record<Phase, number> = { train: 0, on: 0, off: 0 };
const firstPrompts: Array<{ task: BenchTask; prompt: string }> = [];

function spyOn(model: BenchModel): BenchModel {
  let current: { task: BenchTask; phase: Phase; first: boolean } | undefined;
  return {
    ...model,
    startTask: (task, phase, repeat) => {
      current = { task, phase, first: true };
      model.startTask(task, phase, repeat);
    },
    createRegistry: () => {
      const registry = model.createRegistry();
      for (const provider of registry.listProviders()) {
        const generate = provider.generate.bind(provider);
        provider.generate = (request) => {
          const prompt = `${request.systemPrompt}\n${request.userPrompt}`;
          if (current?.first && prompt.includes('"proposedMutations"')) {
            current.first = false;
            firstPrompts.push({ task: current.task, prompt });
            if (prompt.includes(current.task.simulated.good.approach)) taught[current.phase]++;
          }
          return generate(request);
        };
      }
      return registry;
    },
  };
}

let follows: RunResult;
let misled: RunResult;
const { train, heldOut } = buildSuite(10, 1);

beforeAll(async () => {
  const results = await runBenchmark({
    models: [spyOn(createSimulatedModel('follows')), spyOn(createSimulatedModel('misled'))],
    train,
    heldOut,
    repeats: 1,
  });
  [follows, misled] = results as [RunResult, RunResult];
}, 120_000);

const rightFirst = (result: RunResult, arm: 'on' | 'off') =>
  result.outcomes.filter((o) => o.arm === arm && o.firstTry).length;

describe('learning benchmark', () => {
  test('training teaches one skill per task type, through the real sleep cycle', () => {
    const [learned] = follows.learned;
    expect(learned!.skills.map((s) => s.taskType).sort()).toEqual(FAMILY_IDS.map((f) => `${f}::ts::single`).sort());
    expect(learned!.skills.map((s) => s.approach).sort()).toEqual(heldOut.map((t) => t.simulated.good.approach).sort());
    expect(learned!.sleepCycleErrors).toEqual([]);
  });

  test('held-out tasks see what was learned with learning on, and never with it off', () => {
    expect(taught.on).toBe(2 * heldOut.length);
    expect(taught.off).toBe(0);
  });

  test('no first prompt gives the answer away', () => {
    expect(firstPrompts.length).toBe(train.length + 4 * heldOut.length);
    for (const { task, prompt } of firstPrompts) {
      expect(prompt).not.toContain('expect(');
      expect(prompt).not.toContain(task.simulated.good.content);
    }
  });

  test('the score follows what the model does with it', () => {
    expect(follows.outcomes).toHaveLength(2 * heldOut.length);
    expect(rightFirst(follows, 'on')).toBe(heldOut.length);
    expect(rightFirst(follows, 'off')).toBeLessThan(heldOut.length);
    expect(rightFirst(misled, 'on')).toBe(0);
    expect(rightFirst(misled, 'off')).toBeGreaterThan(0);
  });

  test('a first change counts however the model writes its path, and results are handed over as they come', async () => {
    const model = createSimulatedModel('follows');
    const dotted: BenchModel = {
      ...model,
      createRegistry: () => {
        const registry = model.createRegistry();
        for (const provider of registry.listProviders()) {
          const generate = provider.generate.bind(provider);
          provider.generate = async (request) => {
            const response = await generate(request);
            return { ...response, content: response.content.replace('"file":"src/', '"file":"./src/') };
          };
        }
        return registry;
      },
    };
    const saved: number[] = [];
    const [result] = await runBenchmark({
      models: [dotted],
      train: train.slice(0, 1),
      heldOut,
      repeats: 1,
      onResults: ([r]) => saved.push(r!.outcomes.length),
    });
    const solvedAtOnce = result!.outcomes.filter((o) => o.solved && o.proposals === 1);
    expect(solvedAtOnce.length).toBeGreaterThan(0);
    expect(solvedAtOnce.every((o) => o.firstTry)).toBe(true);
    expect(saved).toEqual([0, 2, 4, 6, 8, 10]);
  }, 60_000);

  test('a call Vinyan does not wait for is counted for the task that started it', async () => {
    const model = createSimulatedModel('follows');
    const Reflection = 1_000_000;
    let phase: Phase = 'train';
    const reflections: Phase[] = [];
    const reflecting: BenchModel = {
      ...model,
      startTask: (task, p, repeat) => {
        phase = p;
        // Otherwise a Persona reflects once in five minutes.
        clearRateLimits();
        model.startTask(task, p, repeat);
      },
      createRegistry: () => {
        const registry = model.createRegistry();
        registry.register({
          id: 'simulated/tool-uses',
          tier: 'tool-uses',
          generate: async () => {
            reflections.push(phase);
            await Bun.sleep(300);
            return {
              content: '{}',
              toolCalls: [],
              tokensUsed: { input: Reflection, output: 0 },
              model: 'simulated/tool-uses',
              stopReason: 'end_turn',
            };
          },
        });
        return registry;
      },
    };
    const [result] = await runBenchmark({
      models: [reflecting],
      train: train.slice(0, 1),
      heldOut: heldOut.slice(0, 1),
      repeats: 1,
    });
    const started = (p: Phase) => reflections.filter((r) => r === p).length;
    const counted = (tokens: number) => Math.floor(tokens / Reflection);
    expect(started('train')).toBeGreaterThan(0);
    expect(counted(result!.learned[0]!.tokens)).toBe(started('train'));
    for (const o of result!.outcomes) expect(counted(o.tokens)).toBe(started(o.arm));
  }, 60_000);

  test('an error keeps the results so far and marks them incomplete', async () => {
    const model = createSimulatedModel('follows');
    let evaluated = 0;
    const failing: BenchModel = {
      ...model,
      startTask: (task, phase, repeat) => {
        if (phase !== 'train' && ++evaluated === 4) throw new Error('disk full');
        model.startTask(task, phase, repeat);
      },
    };
    const [result] = await runBenchmark({ models: [failing], train: train.slice(0, 1), heldOut, repeats: 1 });
    expect(result!.incomplete).toBe('disk full');
    // The fourth evaluation failed, so the second pair is dropped whole.
    expect(result!.outcomes.map((o) => o.arm).sort()).toEqual(['off', 'on']);
  }, 60_000);

  test('the token cap ends the run and marks it incomplete', async () => {
    let calls = 0;
    const model = createSimulatedModel('follows');
    const counting: BenchModel = {
      ...model,
      createRegistry: () => {
        const registry = model.createRegistry();
        for (const provider of registry.listProviders()) {
          const generate = provider.generate.bind(provider);
          provider.generate = (request) => {
            calls++;
            return generate(request);
          };
        }
        return registry;
      },
    };
    const [result] = await runBenchmark({ models: [counting], train, heldOut, repeats: 1, maxTokens: 1 });
    expect(calls).toBe(1);
    expect(result!.incomplete).toContain('token cap');
    expect(result!.outcomes).toEqual([]);
  }, 60_000);
});
