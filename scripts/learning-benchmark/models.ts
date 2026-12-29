/** Models the benchmark can run with, and the meter that counts and caps what they use. */
import { createDefaultRegistry } from '../../src/orchestrator/factory.ts';
import { LLMProviderRegistry } from '../../src/orchestrator/llm/provider-registry.ts';
import type { LLMProvider, LLMRequest, LLMResponse } from '../../src/orchestrator/types.ts';
import { randomFor } from './stats.ts';
import type { BenchTask } from './suite.ts';

export type Phase = 'train' | 'on' | 'off';

export interface BenchModel {
  /** A simulated model says nothing about what learning is worth. */
  simulated: boolean;
  label: string;
  createRegistry(): LLMProviderRegistry;
  /** Called before each task. */
  startTask(task: BenchTask, phase: Phase, repeat: number): void;
}

/**
 * How a simulated model treats a learned approach during evaluation. All of them
 * train the same way, so the learned state exists and only its effect differs:
 *   follows  uses it          → the benchmark must report an improvement
 *   ignores  pays no heed     → it must report no difference
 *   misled   does the reverse → it must report harm
 */
export type Behaviour = 'follows' | 'ignores' | 'misled';

/** Chance that a simulated attempt meets the convention without any hint. */
const UNAIDED_SUCCESS = 0.5;

/** The lines in which Vinyan shows a learned approach to a Worker. */
function shownApproaches(prompt: string): string {
  return prompt
    .split('\n')
    .filter((line) => /(Proven approach|Unproven approach, on trial): |\(success: \d+%, uses: \d+/.test(line))
    .join('\n');
}

export function createSimulatedModel(behaviour: Behaviour, seed = 1): BenchModel {
  let current: { task: BenchTask; phase: Phase; repeat: number; attempt: number } | undefined;

  function reply(request: LLMRequest): string {
    if (!current) throw new Error('startTask was not called');
    const { task, phase, repeat } = current;
    // Any other caller (planner, critic, spec author) gets an empty object.
    if (!request.systemPrompt.includes('"proposedMutations"')) return '{}';
    const shown = shownApproaches(`${request.systemPrompt}\n${request.userPrompt}`);
    const unaided = randomFor(`${seed}|${repeat}|${phase}|${task.id}|${current.attempt++}`) < UNAIDED_SUCCESS;
    const { good, naive } = task.simulated;
    let answer = unaided ? good : naive;
    if (phase !== 'train' && behaviour === 'misled' && shown) answer = naive;
    if ((phase === 'train' || behaviour === 'follows') && shown.includes(good.approach)) answer = good;
    return JSON.stringify({
      proposedMutations: [{ file: task.file, content: answer.content, explanation: answer.approach }],
      proposedToolCalls: [],
      uncertainties: [],
    });
  }

  return {
    simulated: true,
    label: `simulated (${behaviour})`,
    startTask: (task, phase, repeat) => {
      current = { task, phase, repeat, attempt: 0 };
    },
    createRegistry: () => {
      const registry = new LLMProviderRegistry();
      for (const tier of ['fast', 'balanced', 'powerful'] as const) {
        registry.register({
          id: `simulated/${tier}`,
          tier,
          generate: async (request): Promise<LLMResponse> => {
            const content = reply(request);
            const input = Math.ceil((request.systemPrompt.length + request.userPrompt.length) / 4);
            const output = Math.ceil(content.length / 4);
            return {
              content,
              toolCalls: [],
              tokensUsed: { input, output },
              model: `simulated/${tier}`,
              stopReason: 'end_turn',
            };
          },
        });
      }
      return registry;
    },
  };
}

/** The providers configured in the environment, as `vinyan run` would use them. */
export function createRealModel(): BenchModel {
  const providers = createDefaultRegistry().listProviders();
  if (providers.length === 0) throw new Error('no model provider: set ANTHROPIC_API_KEY or OPENROUTER_API_KEY');
  return {
    simulated: false,
    label: providers.map((p) => p.id).join(', '),
    startTask: () => {},
    createRegistry: () => createDefaultRegistry(),
  };
}

/** Counts every model call of the run and refuses new ones once the cap is spent. */
export class Meter {
  calls = 0;
  tokens = 0;
  /** Calls that threw. Vinyan survives them, so they would pass for wrong answers. */
  errors = 0;
  /** The runner then ends the run and marks it incomplete. */
  capReached = false;
  private readonly running = new Set<Promise<unknown>>();

  constructor(private readonly maxTokens = Number.POSITIVE_INFINITY) {}

  /**
   * Waits for calls still running. Vinyan starts some without waiting for them,
   * such as a Persona's reflection, and they belong to the task that started them.
   */
  async settle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled(this.running);
  }

  snapshot() {
    return { tokens: this.tokens, calls: this.calls, errors: this.errors };
  }

  /** What was used since `before`. */
  since(before: ReturnType<Meter['snapshot']>) {
    return {
      tokens: this.tokens - before.tokens,
      calls: this.calls - before.calls,
      errors: this.errors - before.errors,
    };
  }

  /** Meters every provider of the registry, in place so its health store stays attached. */
  attach(registry: LLMProviderRegistry): LLMProviderRegistry {
    for (const provider of registry.listProviders()) registry.register(this.wrap(provider));
    return registry;
  }

  private wrap(provider: LLMProvider): LLMProvider {
    const metered = async (call: () => Promise<LLMResponse>): Promise<LLMResponse> => {
      if (this.tokens >= this.maxTokens) {
        this.capReached = true;
        throw new Error(`token cap of ${this.maxTokens} reached`);
      }
      this.calls++;
      const response = await call().catch((error) => {
        this.errors++;
        throw error;
      });
      const used = response.tokensUsed;
      this.tokens += used.input + used.output + (used.cacheRead ?? 0) + (used.cacheCreation ?? 0);
      return response;
    };
    const tracked = (call: () => Promise<LLMResponse>): Promise<LLMResponse> => {
      const running = metered(call).finally(() => this.running.delete(running));
      this.running.add(running);
      return running;
    };
    const { generateStream } = provider;
    return {
      ...provider,
      generate: (request) => tracked(() => provider.generate(request)),
      ...(generateStream
        ? { generateStream: (request, onDelta) => tracked(() => generateStream.call(provider, request, onDelta)) }
        : {}),
    };
  }
}
