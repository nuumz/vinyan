/**
 * Orchestrator Factory — wires all dependencies and returns the executeTask function.
 *
 * This is the single entry point for creating a fully-wired orchestrator.
 * Source of truth: spec/tdd.md §16 (Core Loop)
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { existsSync, readdirSync, rmSync, statSync } from 'fs';
import { isAbsolute, join, relative, resolve, sep } from 'path';
import { resolveInstanceId } from '../a2a/identity.ts';
import { attachAuditListener } from '../bus/audit-listener.ts';
import { attachComprehensionTraceListener } from '../bus/comprehension-trace-listener.ts';
import { attachOracleAccuracyListener } from '../bus/oracle-accuracy-listener.ts';
import { attachTraceListener } from '../bus/trace-listener.ts';
import { loadConfig } from '../config/loader.ts';
import type { AgentSpecConfig } from '../config/schema.ts';
import { createBus, type VinyanBus } from '../core/bus.ts';
import { AgentContextStore } from '../db/agent-context-store.ts';
import { AgentProfileStore } from '../db/agent-profile-store.ts';
import { AgentProposalStore } from '../db/agent-proposal-store.ts';
import { ApprovalLedgerStore } from '../db/approval-ledger-store.ts';
import { BidAccuracyStore } from '../db/bid-accuracy-store.ts';
import { CodingCliStore } from '../db/coding-cli-store.ts';
import { ComprehensionStore } from '../db/comprehension-store.ts';
import { LocalOracleProfileStore } from '../db/local-oracle-profile-store.ts';
import { OracleAccuracyStore } from '../db/oracle-accuracy-store.ts';
import { OracleProfileStore } from '../db/oracle-profile-store.ts';
import { PatternStore } from '../db/pattern-store.ts';
import { PersonaFactCitationsStore } from '../db/persona-fact-citations-store.ts';
import { PersonaOverclaimStore } from '../db/persona-overclaim-store.ts';
import { PredictionLedger } from '../db/prediction-ledger.ts';
import { migratePredictionLedgerSchema } from '../db/prediction-ledger-schema.ts';
import { ProviderTrustStore } from '../db/provider-trust-store.ts';
import { RealityAnchorAuditStore } from '../db/reality-anchor-audit-store.ts';
import { RejectedApproachStore } from '../db/rejected-approach-store.ts';
import { RoleProtocolRunStore } from '../db/role-protocol-run-store.ts';
import { RoomStore } from '../db/room-store.ts';
import { RuleStore } from '../db/rule-store.ts';
import { ShadowStore } from '../db/shadow-store.ts';
import { SkillOutcomeStore } from '../db/skill-outcome-store.ts';
import { SkillStore } from '../db/skill-store.ts';
import { SkillTrustLedgerStore } from '../db/skill-trust-ledger-store.ts';
import { TaskCheckpointStore } from '../db/task-checkpoint-store.ts';
import { TaskEventStore } from '../db/task-event-store.ts';
import { TraceStore } from '../db/trace-store.ts';
import { UserPreferenceStore } from '../db/user-preference-store.ts';
import { VinyanDB } from '../db/vinyan-db.ts';
import { WorkerStore } from '../db/worker-store.ts';
import { BudgetEnforcer } from '../economy/budget-enforcer.ts';
import { CostLedger } from '../economy/cost-ledger.ts';
import { CostPredictor } from '../economy/cost-predictor.ts';
import { DynamicBudgetAllocator } from '../economy/dynamic-budget-allocator.ts';
import type { EconomyConfig } from '../economy/economy-config.ts';
import { FederationBudgetPool } from '../economy/federation-budget-pool.ts';
import { FederationCostRelay } from '../economy/federation-cost-relay.ts';
import { MarketScheduler } from '../economy/market/market-scheduler.ts';
import { runGate as runOracleGate, setGateDeps } from '../gate/gate.ts';
import type { MessagingAdapterLifecycleManager } from '../gateway/lifecycle.ts';
import { type ScheduleRunnerHandle, setupScheduleRunner } from '../gateway/scheduling/wiring.ts';
import { MCPClientPool, type MCPServerConfig } from '../mcp/client.ts';
import type { McpSourceZone } from '../mcp/ecp-translation.ts';
import { dedupePreVinyanSources, loadMcpJsonServers, mergeMcpServerSources } from '../mcp/mcp-json-loader.ts';
import { DegradationStatusTracker } from '../observability/degradation-status.ts';
import { GapHDetector } from '../observability/gap-h-detector.ts';
import { MetricsCollector } from '../observability/metrics.ts';
import { verify as depVerify } from '../oracle/dep/dep-analyzer.ts';
import { verify as goalAlignmentVerify } from '../oracle/goal-alignment/goal-alignment-verifier.ts';
import { loadBundleManifests } from '../plugin/index.ts';
import type { PluginRegistry } from '../plugin/registry.ts';
import { populateProviderKeysFromKeychain } from '../security/keychain.ts';
import { SkillArtifactStore } from '../skills/artifact-store.ts';
import { AutonomousSkillCreator } from '../skills/autonomous/creator.ts';
import { buildLLMDraftGenerator } from '../skills/autonomous/draft-generator-llm.ts';
import { buildImporterCriticFn } from '../skills/hub/critic-adapter.ts';
import { buildImporterGateFn } from '../skills/hub/gate-adapter.ts';
import { createSimpleSkillRegistry, type SimpleSkillRegistry } from '../skills/simple/registry.ts';
import { buildSyncSkillResolver } from '../skills/sync-skill-resolver.ts';
import {
  type ReactiveTraceSummary,
  reactiveRuleToEvolutionary,
  synthesizeReactiveRule,
  traceToReactiveSummary,
} from '../sleep-cycle/reactive-cycle.ts';
import { SleepCycleRunner } from '../sleep-cycle/sleep-cycle.ts';
import { FileWatcher } from '../world-graph/file-watcher.ts';
import { WorldGraph } from '../world-graph/world-graph.ts';
import type { AgentLoopDeps } from './agent/agent-loop.ts';
import { runAgentLoop } from './agent/agent-loop.ts';
import { AgentEvolution } from './agent-context/agent-evolution.ts';
import { AgentContextBuilder } from './agent-context/context-builder.ts';
import { AgentContextUpdater } from './agent-context/context-updater.ts';
import { SoulReflector } from './agent-context/soul-reflector.ts';
import { SoulStore } from './agent-context/soul-store.ts';
import { AgentMemoryAPIImpl } from './agent-memory/agent-memory-impl.ts';
import { createAgentRouter } from './agent-router.ts';
import { LocalHubAcquirer } from './agents/local-hub-acquirer.ts';
import { scanAgentMarkdown, soulsByIdFrom } from './agents/markdown-loader.ts';
import { PsychosisMonitor } from './agents/reality-anchor/psychosis-monitor.ts';
import { RealityAnchorReGrounder } from './agents/reality-anchor/regrounder.ts';
import { loadAgentRegistry } from './agents/registry.ts';
import { registerBuiltinProtocols } from './agents/role-protocols/builtin/researcher-investigate.ts';
import { listRoleProtocolIds } from './agents/role-protocols/registry.ts';
import { NullSkillAcquirer, type SkillAcquirer } from './agents/skill-acquirer.ts';
import { buildSkillDiscoveryWiring } from './agents/skill-discovery-wiring.ts';
import { evaluateOverclaim, SkillUsageTracker } from './agents/skill-usage-tracker.ts';
import { ApprovalGate as ApprovalGateImpl } from './approval-gate.ts';
import { ComprehensionCalibrator } from './comprehension/learning/calibrator.ts';
import { newLlmComprehender } from './comprehension/llm-comprehender.ts';
import { DefaultConcurrentDispatcher } from './concurrent-dispatcher.ts';
import { executeTask, type OrchestratorDeps } from './core-loop.ts';
import { checkCrossFamily } from './critic/cross-family-guard.ts';
import { DebateBudgetGuard } from './critic/debate-budget-guard.ts';
import { ArchitectureDebateCritic, DebateRouterCritic } from './critic/debate-mode.ts';
import { LLMCriticImpl } from './critic/llm-critic-impl.ts';
import type { DataGateThresholds } from './data-gate.ts';
import { attachDegradationEventBridge } from './degradation-strategy.ts';
import { DelegationRouter } from './delegation-router.ts';
import { buildEcosystem, type EcosystemBundle } from './ecosystem/builder.ts';
import { TaskFactsRegistry } from './ecosystem/task-facts-registry.ts';
import { DefaultEngineSelector } from './engine-selector.ts';
import { HumanECPBridge } from './engines/human-ecp-bridge.ts';
import { Z3ReasoningEngine } from './engines/z3-reasoning-engine.ts';
import {
  ClaudeCodeAdapter,
  CodingCliConfigSchema,
  CodingCliWorkflowStrategy,
  ExternalCodingCliController,
  GitHubCopilotAdapter,
} from './external-coding-cli/index.ts';
import { CapabilityModel } from './fleet/capability-model.ts';
import { WorkerLifecycle } from './fleet/worker-lifecycle.ts';
import { WorkerSelector } from './fleet/worker-selector.ts';
import {
  type FailureCluster,
  type FailureClusterConfig,
  FailureClusterDetector,
} from './goal-satisfaction/failure-cluster-detector.ts';
import { DefaultGoalEvaluator } from './goal-satisfaction/goal-evaluator.ts';
import { InstanceCoordinator } from './instance-coordinator.ts';
import { createAnthropicProvider } from './llm/anthropic-provider.ts';
import { workerIdForEngine } from './llm/engine-worker-binding.ts';
import { loadInstructionMemory } from './llm/instruction-loader.ts';
import { startLLMProxy } from './llm/llm-proxy.ts';
import { LLMReasoningEngine, ReasoningEngineRegistry } from './llm/llm-reasoning-engine.ts';
import { registerOpenRouterProviders } from './llm/openrouter-provider.ts';
import { compressPerception } from './llm/perception-compressor.ts';
import { applyGovernanceToRegistry } from './llm/provider-governance.ts';
import { ProviderHealthStore } from './llm/provider-health.ts';
import { LLMProviderRegistry } from './llm/provider-registry.ts';
import { buildMcpToolMap } from './mcp/mcp-tool-adapter.ts';
import { OracleEMACalibrator } from './monitoring/oracle-ema-calibrator.ts';
import { RegressionMonitor } from './monitoring/regression-monitor.ts';
import { attachTaskEventRecorder } from './observability/task-event-recorder.ts';
import { OracleGateAdapter } from './oracle-gate-adapter.ts';
import { PerceptionAssemblerImpl } from './perception.ts';
import { initializePlugins, type PluginInitResult } from './plugin-init.ts';
import { ErrorAttributionBus } from './prediction/error-attribution-bus.ts';
import { FileStatsCache } from './prediction/file-stats-cache.ts';
import { ForwardPredictorImpl } from './prediction/forward-predictor.ts';
import { PercentileCache } from './prediction/percentile-cache.ts';
import { CalibratedSelfModel, SelfModelStub } from './prediction/self-model.ts';
import { FleetRegistry } from './profile/fleet-registry.ts';
import { LocalOracleGates, type LocalOracleProfile } from './profile/local-oracle-gates.ts';
import { ProfileLifecycle } from './profile/profile-lifecycle.ts';
import { RemediationEngine } from './remediation-engine.ts';
import { DecompositionLearner } from './replan/decomposition-learner.ts';
import { buildFailurePatternLibrary } from './replan/failure-pattern-library.ts';
import { DefaultReplanEngine, type ReplanEngineConfig } from './replan/replan-engine.ts';
import { RiskRouterImpl } from './risk-router-adapter.ts';
import { RoomDispatcher } from './room/room-dispatcher.ts';
import { ShadowRunner } from './shadow-runner.ts';
import { SkillManager } from './skill-manager.ts';
import { createSpecialistRegistry } from './specialist-prompt/registry.ts';
import { TaskDecomposerImpl, TaskDecomposerStub } from './task-decomposer.ts';
import { createTaskQueue } from './task-queue.ts';
import { LLMTestGeneratorImpl } from './test-gen/llm-test-generator.ts';
import { DefaultThinkingPolicyCompiler } from './thinking/thinking-compiler.ts';
import { ToolExecutor } from './tools/tool-executor.ts';
import type { Tool } from './tools/tool-interface.ts';
import { TraceCollectorImpl } from './trace-collector.ts';
import type { AgentPreferences, AgentProfile, EngineProfile, ReasoningEngine, TaskInput, TaskResult } from './types.ts';
import { UnderstandingEngine } from './understanding/understanding-engine.ts';
import { UserInterestMiner } from './user-context/user-interest-miner.ts';
import { setupUserMdObserver } from './user-context/wiring.ts';
import { WorkerPoolImpl } from './worker/worker-pool.ts';
import { WorkflowRegistry } from './workflow/workflow-registry.ts';

export interface OrchestratorConfig {
  workspace: string;
  /** Override the LLM provider registry (useful for testing with mock providers). */
  registry?: LLMProviderRegistry;
  /**
   * Override with a RE-agnostic engine registry — preferred over `registry` when provided.
   * Any ReasoningEngine (LLM, symbolic, AGI) can be registered here.
   * If omitted, the LLM registry is wrapped via ReasoningEngineRegistry.fromLLMRegistry().
   */
  engineRegistry?: ReasoningEngineRegistry;
  /** Use subprocess for worker dispatch (default: true for A1/A6 isolation). */
  useSubprocess?: boolean;
  /** Provide an existing bus instance (one is created if omitted). */
  bus?: VinyanBus;
  /** Override oracle gate (for testing escalation and fail-closed scenarios). */
  oracleGate?: import('./core-loop.ts').OracleGate;
  /** Override critic engine (for testing fail-closed behavior). */
  criticEngine?: import('./critic/critic-engine.ts').CriticEngine;
  /**
   * Book-integration Wave 1.1: worker-level silence watchdog config.
   * Omit (default) → conservative 15 s warn / 45 s stall thresholds.
   * Pass a custom SilentAgentConfig to tune for long-running tasks.
   */
  silentAgentConfig?: import('../guardrails/silent-agent.ts').SilentAgentConfig;
  /**
   * Book-integration Wave 5.7a: per-task Architecture Debate cap.
   * Default: 1 — a task can fire the debate at most once across its
   * entire inner retry loop. Set to 0 to disable debate entirely, or
   * to a larger number to allow re-runs after failed retries.
   */
  debateMaxPerTask?: number;
  /**
   * Book-integration Wave 5.7b: per-day Architecture Debate cap.
   * Rolling counter of debate fires between midnight UTC and the
   * next midnight. Default: undefined (no day cap; only per-task
   * cap enforced). Set to 0 to disable debate for the whole day.
   */
  debateMaxPerDay?: number;
  /**
   * Enable LLM proxy for credential isolation (A6).
   * Default: `true` when subprocess workers are used (the production case).
   * Tests with `useSubprocess: false` are unaffected. Pass `false` to opt out
   * (legacy mode forwards `*_API_KEY` to worker subprocesses — A6 violation).
   */
  llmProxy?: boolean;
  /**
   * Pull provider API keys from the OS keychain at startup (G2+ — A6).
   * Default: `false`. When `true`, missing env vars (e.g., `ANTHROPIC_API_KEY`)
   * are populated from the keychain entry stored under service `vinyan`,
   * account = env-var name. Existing env vars take precedence. macOS prompts
   * the user on first read; Linux requires `secret-tool` (libsecret).
   * See src/security/keychain.ts for setup commands.
   */
  useKeychain?: boolean;
  /** Session manager for conversation agent mode (optional — wired into deps if provided). */
  sessionManager?: import('../api/session-manager.ts').SessionManager;
  /**
   * Shared VinyanDB handle. Callers that also need the same database outside
   * the orchestrator (e.g. serve.ts constructs SessionStore + SessionManager
   * from it) MUST inject the handle here so we don't open a second bun:sqlite
   * connection on the same WAL file — that duplicates migration passes, gives
   * each connection its own cache/journal snapshot, and risks SQLITE_BUSY.
   * When provided, the orchestrator will NOT close this handle on teardown —
   * lifecycle stays with the caller.
   */
  db?: import('../db/vinyan-db.ts').VinyanDB;
  /**
   * Allowlist of engine ID prefixes for auto-registration into worker_profiles.
   * Defaults to the legacy LLM vendor list. Pass [] to disable allowlist filtering
   * (useful when using a custom engineRegistry with non-LLM REs).
   */
  workerModelAllowlist?: string[];
  /**
   * Unified AgentProfile: bootstrap policy for newly-registered workers.
   *   'earn'       — register newcomers as `probation`; promote via Wilson LB gate
   *                 from real traces. Existing providers with ≥ probationMinTasks
   *                 historical traces are grandfathered to `active`.
   *   'grandfather' — register newcomers as `active`.
   * Default: 'grandfather'. Under 'earn', a fresh install has only probation
   * workers, and the I10 gate withholds every verified mutation until promotion —
   * on a single-provider install there is no alternative worker to validate
   * against, so tasks can never land changes. The oracle gate (A1/A3) remains the
   * verification authority either way; opt into 'earn' for multi-provider fleet
   * installs where cross-worker shadow validation is actually possible.
   */
  workerBootstrapPolicy?: 'earn' | 'grandfather';
  /** Command approval gate — enables interactive approval for unlisted shell commands. */
  commandApprovalGate?: import('./tools/command-approval-gate.ts').CommandApprovalGate;
  /** Enable background workspace watching for WorldGraph invalidation (default: true). */
  watchWorkspace?: boolean;
  /** Capability research provider adapters. External adapters normalize at the boundary. */
  knowledgeProviders?: readonly import('./capabilities/knowledge-acquisition.ts').KnowledgeProvider[];
  /** Optional deterministic provider order for capability research. */
  knowledgeProviderOrder?: readonly import('./capabilities/knowledge-acquisition.ts').KnowledgeProviderId[];
  /**
   * Test-only override for the External Coding CLI workflow strategy. When
   * set, the factory uses this instance instead of constructing one from
   * the default ClaudeCode/Copilot adapters. Production callers leave this
   * undefined — it exists so integration tests can inject a fake strategy
   * that captures `step` arguments and returns a deterministic outcome
   * without spawning a subprocess. Pass `null` to explicitly disable the
   * strategy (simulates "External Coding CLI not configured").
   */
  codingCliStrategyOverride?: CodingCliWorkflowStrategy | null;
}

export interface Orchestrator {
  executeTask(input: TaskInput): Promise<TaskResult>;
  /** K2.3: Execute multiple tasks concurrently with file-lock conflict prevention. */
  executeTaskBatch(tasks: TaskInput[]): Promise<TaskResult[]>;
  traceCollector: TraceCollectorImpl;
  traceListener: { getMetrics: () => import('../bus/trace-listener.ts').TraceTelemetry; detach: () => void };
  bus: VinyanBus;
  /**
   * Optional session manager — set when `OrchestratorConfig.sessionManager`
   * is provided. Exposed on the public interface (PR #11) so the TUI's
   * embedded DataSource can query conversation history for the new Chat
   * tab without going through a side channel. API server already takes
   * sessionManager directly via `APIServerDeps`.
   */
  sessionManager?: import('../api/session-manager.ts').SessionManager;
  shadowRunner?: ShadowRunner;
  skillManager?: SkillManager;
  sleepCycleRunner?: SleepCycleRunner;
  workerLifecycle?: WorkerLifecycle;
  // Unified profile layer (Step 1-3 of the AgentProfile ultraplan).
  localOracleProfileStore?: LocalOracleProfileStore;
  localOracleLifecycle?: ProfileLifecycle<LocalOracleProfile>;
  fleetRegistry?: import('./profile/fleet-registry.ts').FleetRegistry;
  // Exposed stores for API server (G7)
  traceStore?: TraceStore;
  /** Per-task durable event log for historical UI process replay. */
  taskEventStore?: TaskEventStore;
  ruleStore?: RuleStore;
  skillStore?: SkillStore;
  /** Hybrid skills — simple Claude-Code-compatible SKILL.md registry. */
  simpleSkillRegistry?: SimpleSkillRegistry;
  /** Hybrid skills — heavy epistemic SKILL.md artifact store. */
  skillArtifactStore?: SkillArtifactStore;
  patternStore?: PatternStore;
  shadowStore?: ShadowStore;
  workerStore?: WorkerStore;
  /** AgentProfileStore — workspace singleton (Vinyan Agent identity). */
  agentProfileStore?: AgentProfileStore;
  /** Resolved AgentProfile snapshot from bootstrap (convenience). */
  agentProfile?: AgentProfile;
  /** AgentContextStore — per-agent episodic memory and learned skills. */
  agentContextStore?: AgentContextStore;
  /** Pending persistent custom-agent proposals mined during sleep-cycle. */
  agentProposalStore?: AgentProposalStore;
  /** AgentRegistry — merged built-in + config agent specs. */
  agentRegistry?: ReturnType<typeof loadAgentRegistry>;
  /** MCP client pool — exposed read-only for dashboard inspection. */
  mcpClientPool?: MCPClientPool;
  /** Oracle accuracy store — per-oracle verdict outcomes for /oracles dashboard. */
  oracleAccuracyStore?: OracleAccuracyStore;
  /** Prediction ledger — recorded predictions + Brier scores for /calibration dashboard. */
  predictionLedger?: PredictionLedger;
  /** Provider trust store — per-(provider, capability) reliability for /providers dashboard. */
  providerTrustStore?: ProviderTrustStore;
  /** Federation budget pool — shared across instances for /federation dashboard. */
  federationBudgetPool?: import('../economy/federation-budget-pool.ts').FederationBudgetPool;
  /** Market scheduler — Vickrey auction + phase for /market dashboard. */
  marketScheduler?: import('../economy/market/market-scheduler.ts').MarketScheduler;
  /** Capability model — per-worker capability scores, for /engines deepen. */
  capabilityModel?: import('./fleet/capability-model.ts').CapabilityModel;
  /**
   * Live Reasoning Engine registry. Always populated when at least one LLM
   * provider is configured. Surfaces to the API server so the /engines
   * dashboard can list engines that exist NOW (registration time), distinct
   * from `workerStore` which records engines that have appeared in past
   * traces.
   */
  engineRegistry?: ReasoningEngineRegistry;
  /**
   * Raw LLM provider registry. Always populated when at least one LLM
   * provider is configured. Exposed so the API server can run small
   * one-shot generations (e.g. human-input answer suggestions) without
   * spinning up a full task.
   */
  llmRegistry?: LLMProviderRegistry;
  worldGraph?: WorldGraph;
  metricsCollector?: MetricsCollector;
  /** A9 / T4: live operator visibility surface; undefined when disabled in config. */
  degradationStatus?: DegradationStatusTracker;
  approvalGate?: ApprovalGateImpl;
  /** R5: durable approval ledger; surfaced for API + doctor diagnostics. */
  approvalLedgerStore?: ApprovalLedgerStore;
  // Economy stores (exposed for API/TUI)
  costLedger?: import('../economy/cost-ledger.ts').CostLedger;
  budgetEnforcer?: import('../economy/budget-enforcer.ts').BudgetEnforcer;
  /** Economy E2 — cost prediction. Present whenever `economy.enabled` and SQLite are. */
  costPredictor?: import('../economy/cost-predictor.ts').CostPredictor;
  /** Economy E2 — dynamic per-task token budgets. Present alongside costPredictor. */
  dynamicBudgetAllocator?: import('../economy/dynamic-budget-allocator.ts').DynamicBudgetAllocator;
  /**
   * W2 Plugin Registry — populated when `config.plugins.enabled` is true.
   * `undefined` otherwise. Tests/consumers should `await pluginsReady` before
   * inspecting this field because plugin discovery is async.
   */
  pluginRegistry?: PluginRegistry;
  /**
   * W2 messaging-adapter lifecycle (Gateway H1). `startAll` / `stopAll` the
   * subset of plugins whose category is `messaging-adapter`. Only populated
   * alongside `pluginRegistry`.
   */
  messagingLifecycle?: MessagingAdapterLifecycleManager;
  /**
   * Non-fatal warnings raised during plugin discovery / memory or skill
   * tool registration. Only populated alongside `pluginRegistry`.
   */
  pluginWarnings?: readonly string[];
  /**
   * Resolves once the W2 plugin init coroutine has finished (registry
   * ingested discovered plugins; optional auto-activation applied). Tests
   * awaiting `pluginRegistry` should `await pluginsReady` first. Only
   * populated when `config.plugins.enabled` is true.
   */
  pluginsReady?: Promise<PluginInitResult>;
  /**
   * External Coding CLI controller — wired when at least one provider
   * adapter detects an installed CLI binary. Exposed so the API server
   * can mount `/api/v1/coding-cli/*` and so tests can drive the
   * controller directly.
   */
  codingCliController?: import('./external-coding-cli/external-coding-cli-controller.ts').ExternalCodingCliController;
  /**
   * Workflow strategy wrapping the controller — same instance used by the
   * core-loop's external-coding-cli fast-path AND by workflow plans that
   * explicitly emit `strategy: 'external-coding-cli'`.
   */
  codingCliStrategy?: import('./external-coding-cli/external-coding-cli-workflow-strategy.ts').CodingCliWorkflowStrategy;
  /** Persistence backing for coding-cli sessions (mirrors `traceStore`). */
  codingCliStore?: import('../db/coding-cli-store.ts').CodingCliStore;
  /**
   * Durable agent-cron store. Always-on when a DB handle is available —
   * the table itself ships in migration 006, so any installation that
   * has migrated past version 6 can drive the scheduler API without
   * extra config. Exposing it on the orchestrator lets `cli/serve.ts`
   * pass it straight through to `APIServerDeps.gatewayScheduleStore`.
   */
  gatewayScheduleStore?: import('../db/gateway-schedule-store.ts').GatewayScheduleStore;
  /**
   * Skill proposal quarantine store (mig 029). Always-on when a DB
   * handle is available — backs `/api/v1/skill-proposals/*`.
   */
  skillProposalStore?: import('../db/skill-proposal-store.ts').SkillProposalStore;
  /**
   * Restart-safe autogenerator tracker (mig 031). Persists per-
   * signature counters so a restart doesn't lose progress while
   * still gating against unsafe promotion of carryover state (R3).
   */
  skillAutogenStateStore?: import('../skills/autogen-state-store.ts').SkillAutogenStateStore;
  /**
   * Adaptive parameter ledger (mig 030). Records every threshold
   * change for the autogenerator policy with provenance (R1).
   */
  parameterLedger?: import('./adaptive-params/parameter-ledger.ts').ParameterLedger;
  /**
   * Adaptive parameter store — runtime read/write surface for ceiling
   * parameters (e.g. `cot.reuse_max_staleness_ms`). Constructed when a
   * DB-backed ledger is available so adaptations survive restart;
   * absent only when construction failed (a single warn-level log
   * fires) or no DB is wired (test harness). Consumers fall back to
   * registry defaults when absent (A9).
   */
  parameterStore?: import('./adaptive-params/parameter-store.ts').ParameterStore;
  getSessionCount(): number;
  /**
   * Release all resources held by the orchestrator. Awaits truly async
   * teardown (chokidar file-watcher, MCP subprocess pool) so callers
   * can guarantee process exit is not blocked on leftover fds / pipes.
   * Legacy callers that do not await get fire-and-forget behavior —
   * equivalent to the old sync signature.
   */
  close(): Promise<void>;
}

/**
 * Await `p`, but give up after `ms` and resolve anyway. The timer is
 * unref'd so it never holds the event loop alive on its own. Used for
 * shutdown steps where we want best-effort cleanup but cannot let a
 * misbehaving resource block process exit.
 */
async function raceTimeout<T>(p: Promise<T>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const to = new Promise<void>((resolve) => {
    timer = setTimeout(() => resolve(), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    await Promise.race([p.then(() => undefined), to]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function cleanupStaleOverlays(workspace: string, maxAgeMs: number = 7_200_000): number {
  const sessionsDir = join(workspace, '.vinyan', 'sessions');
  if (!existsSync(sessionsDir)) return 0;
  let cleaned = 0;
  for (const dir of readdirSync(sessionsDir)) {
    const fullPath = join(sessionsDir, dir);
    try {
      const stat = statSync(fullPath);
      if (Date.now() - stat.mtimeMs > maxAgeMs) {
        rmSync(fullPath, { recursive: true, force: true });
        cleaned++;
      }
    } catch {
      /* skip if inaccessible */
    }
  }
  return cleaned;
}

export function createOrchestrator(config: OrchestratorConfig): Orchestrator {
  const { workspace } = config;
  const bus = config.bus ?? createBus();
  const factoryBusUnsubs: Array<() => void> = [];
  const trackBusListener = (unsubscribe: () => void) => {
    factoryBusUnsubs.push(unsubscribe);
  };

  // Phase A2.5 — register all built-in role protocols with the registry.
  // Idempotent (re-register overwrites with identical content), so calling
  // this on every orchestrator boot is safe. Personas with `roleProtocolId`
  // resolve via this registry in `phase-generate`'s driver routing branch.
  registerBuiltinProtocols();

  // Cleanup stale overlay directories from crashed sessions
  const staleCount = cleanupStaleOverlays(workspace);
  if (staleCount > 0) console.warn(`[vinyan] Cleaned up ${staleCount} stale session overlays`);

  // G2+: Optionally fill missing provider keys from the OS keychain BEFORE
  // building the registry. Env vars still win (so `ANTHROPIC_API_KEY=...
  // bun run vinyan run` keeps overriding behaviour). When the caller supplied
  // their own registry we skip — they own credential resolution.
  if (config.useKeychain && !config.registry) {
    const result = populateProviderKeysFromKeychain();
    if (result.populated.length > 0) {
      console.warn(`[vinyan] Loaded ${result.populated.length} key(s) from keychain (${result.backend})`);
    }
  }

  // Set up LLM provider registry. Pass the bus so providers can emit
  // `llm:retry_attempt` per backoff sleep — keeps the delegate watchdog
  // and dashboards from interpreting silent 429 retry storms as a hang.
  const registry = config.registry ?? createDefaultRegistry(bus);

  // Set up persistent database. When the caller injected a handle, reuse it
  // so we don't open a second bun:sqlite connection on the same WAL file.
  // `ownsDb` controls whether close() also closes the handle — injected
  // handles belong to the caller.
  const injectedDb = config.db;
  let db: VinyanDB | undefined = injectedDb;
  const ownsDb = !injectedDb;
  let traceStore: TraceStore | undefined;
  let oracleAccuracyStore: OracleAccuracyStore | undefined;
  try {
    if (!db) {
      db = new VinyanDB(join(workspace, '.vinyan', 'vinyan.db'));
    }
    traceStore = new TraceStore(db.getDb());
    oracleAccuracyStore = new OracleAccuracyStore(db.getDb());
  } catch {
    // SQLite unavailable — fall back to in-memory only
  }

  // Per-task bus event log for historical UI replay (process timeline,
  // plan, tool calls, oracle verdicts after page reload). Optional — the
  // recorder is attached only when DB is healthy.
  let taskEventStore: TaskEventStore | undefined;
  if (db) {
    try {
      taskEventStore = new TaskEventStore(db.getDb());
    } catch {
      // Best-effort; missing migration shouldn't break orchestrator boot.
    }
  }

  // Phase 2 stores — all use same db instance
  let patternStore: PatternStore | undefined;
  let shadowStore: ShadowStore | undefined;
  let skillStore: SkillStore | undefined;
  let ruleStore: RuleStore | undefined;
  let workerStore: WorkerStore | undefined;
  let rejectedApproachStore: RejectedApproachStore | undefined;
  let providerTrustStore: ProviderTrustStore | undefined;
  let skillOutcomeStore: SkillOutcomeStore | undefined;
  let roleProtocolRunStore: import('../db/role-protocol-run-store.ts').RoleProtocolRunStore | undefined;
  let personaFactCitationsStore: PersonaFactCitationsStore | undefined;
  let realityAnchorAuditStore: RealityAnchorAuditStore | undefined;
  let realityAnchorReGrounder: RealityAnchorReGrounder | undefined;
  // Phase-6: skill acquirer; defaults to NullSkillAcquirer when no DB/workspace
  // path so deps consumers can call `.acquireForGap` unconditionally.
  let skillAcquirer: SkillAcquirer = NullSkillAcquirer;
  // Phase-15 Item 1: deferred wiring handle for the optional hub-fetch
  // fallback on the LocalHubAcquirer. Built alongside the acquirer when DB
  // is available; importer is attached later (after criticEngine is wired).
  let skillDiscoveryWiring: import('./agents/skill-discovery-wiring.ts').SkillDiscoveryWiring | undefined;
  let comprehensionStore: ComprehensionStore | undefined;
  let userPreferenceStore: UserPreferenceStore | undefined;
  let agentContextStore: AgentContextStore | undefined;
  let agentProposalStore: AgentProposalStore | undefined;
  let agentProfileStore: AgentProfileStore | undefined;
  let agentProfile: AgentProfile | undefined;
  if (db) {
    patternStore = new PatternStore(db.getDb());
    shadowStore = new ShadowStore(db.getDb());
    skillStore = new SkillStore(db.getDb());
    ruleStore = new RuleStore(db.getDb());
    workerStore = new WorkerStore(db.getDb());
    rejectedApproachStore = new RejectedApproachStore(db.getDb());
    providerTrustStore = new ProviderTrustStore(db.getDb());
    skillOutcomeStore = new SkillOutcomeStore(db.getDb());
    // Phase A2.5 — role-protocol per-step audit store. Consumed by
    // phase-generate via OrchestratorDeps.
    roleProtocolRunStore = new RoleProtocolRunStore(db.getDb());
    // Phase C1 — persona fact-citation ledger. Phase-verify writes one
    // row per `verified` oracle verdict for personas with `agentId` set;
    // DelusionDetector (C2) reads it to detect stale beliefs.
    personaFactCitationsStore = new PersonaFactCitationsStore(db.getDb());
    // Phase C4 — reality-anchor audit store. RealityAnchorReGrounder
    // (wired below, after parameterStore) writes one row per state
    // transition + sub-action stage. Operator dashboards + boot-time
    // state hydration both read from this table.
    realityAnchorAuditStore = new RealityAnchorAuditStore(db.getDb());

    // Phase-6: skill acquirer scans `.vinyan/skills/` for skills that match
    // a runtime gap. Phase-15 (Item 1) layers an optional hub-fetch path
    // on top: when `skills.discovery` is configured with both a candidate
    // map and a non-'none' adapter, the acquirer falls through to the
    // SkillImporter on cache miss. Default 'none' adapter keeps every
    // existing setup local-only with zero behavioural drift.
    const acquirerArtifactStore = new SkillArtifactStore({ rootDir: join(workspace, '.vinyan', 'skills') });
    skillDiscoveryWiring = buildSkillDiscoveryWiring({
      vinyanConfig: loadConfig(workspace),
      db: db.getDb(),
      workspace,
      profile: 'default',
      artifactStore: acquirerArtifactStore,
    });
    skillAcquirer = new LocalHubAcquirer({
      artifactStore: acquirerArtifactStore,
      ...(skillDiscoveryWiring.discoverCandidateIds
        ? { discoverCandidateIds: skillDiscoveryWiring.discoverCandidateIds }
        : {}),
      // `importer` is set later via skillDiscoveryWiring.attachImporter(...)
      // once `criticEngine` is constructed further down in this factory.
    });
    comprehensionStore = new ComprehensionStore(db.getDb());
    userPreferenceStore = new UserPreferenceStore(db.getDb());
    agentContextStore = new AgentContextStore(db.getDb());
    agentProposalStore = new AgentProposalStore(db.getDb());

    // AgentProfile — workspace-level Vinyan Agent identity (singleton)
    agentProfileStore = new AgentProfileStore(db.getDb());
    agentProfile = bootstrapAgentProfile(agentProfileStore, workspace, config);
  }

  // Phase 4: Auto-register existing LLM providers as WorkerProfiles (PH4.0 data seeding).
  // fleetConfig is loaded lower; use the same default probation threshold here.
  if (workerStore) {
    autoRegisterWorkers(
      registry,
      workerStore,
      bus,
      config.workerModelAllowlist,
      config.engineRegistry,
      config.workerBootstrapPolicy ?? 'grandfather',
      30,
    );
  }

  // Set up WorldGraph for fact invalidation (A4: content-addressed truth)
  let worldGraph: WorldGraph | undefined;
  let fileWatcher: FileWatcher | undefined;
  try {
    worldGraph = new WorldGraph(join(workspace, '.vinyan', 'world-graph.db'), { workspaceRoot: workspace });
    // A4: Watch workspace for external file changes — auto-invalidate stale facts
    if (config.watchWorkspace !== false) {
      fileWatcher = new FileWatcher(worldGraph, workspace);
      fileWatcher.start();
    }
  } catch {
    // WorldGraph unavailable — fact invalidation disabled
  }

  // Load config to unify routing thresholds and Phase 4 governance parameters
  let routingThresholds: { l0_max_risk: number; l1_max_risk: number; l2_max_risk: number } | undefined;
  let extensibleThinkingEnabled = true; // default: enabled
  let extensibleThinkingConfig:
    | { thresholds?: { riskBoundary: number; uncertaintyBoundary: number }; auditSampleRate?: number }
    | undefined;
  let fleetConfig:
    | {
        probation_min_tasks: number;
        demotion_window_tasks: number;
        demotion_max_reentries: number;
        reentry_cooldown_sessions: number;
        epsilon_worker: number;
        diversity_cap_pct: number;
      }
    | undefined;
  // Wave 1: Goal-Satisfaction Outer Loop config (gated OFF by default).
  let goalLoopConfig: { enabled: boolean; maxOuterIterations: number; goalSatisfactionThreshold: number } | undefined;
  // Wave 3: Agent-Facing Memory API — default ON (additive).
  let agentMemoryEnabled = true;
  // C1: critic historical-adversary mode — default OFF (opt-in).
  let criticHistoricalAdversaryEnabled = false;
  // Wave 2: Replan Engine config (gated OFF by default, requires goalLoop).
  let replanConfig: ReplanEngineConfig | undefined;
  // Wave 5a: Reactive micro-learning config (gated OFF by default).
  let reactiveLearningConfig: FailureClusterConfig | undefined;
  // Wave 5b: Skill hints config (default ON when config absent).
  let skillHintsConfig: { enabled: boolean; topK: number } = { enabled: true, topK: 3 };
  // A10 / T6: goal-and-time grounding policy (thresholds + opt-in extended actions).
  let goalGroundingPolicy: import('./goal-grounding.ts').GoalGroundingPolicy | undefined;
  // Wave 4: Agent-loop goal-driven termination (gated OFF by default).
  let agentLoopGoalTerminationConfig:
    | {
        enabled: boolean;
        maxContinuations: number;
        continuationBudgetFraction: number;
        goalSatisfactionThreshold: number;
      }
    | undefined;
  // Phase 2: realtime streaming (token-level `agent:text_delta`). Default OFF.
  let streamingAssistantDelta = false;
  // A9 / T4: degradation status tracker config (operator visibility surface).
  let degradationStatusEnabled = true;
  let degradationStatusTtlMs: number | undefined;
  try {
    const vinyanConfig = loadConfig(workspace);
    if (vinyanConfig.orchestrator) {
      const r = vinyanConfig.orchestrator.routing;
      routingThresholds = { l0_max_risk: r.l0_max_risk, l1_max_risk: r.l1_max_risk, l2_max_risk: r.l2_max_risk };
      extensibleThinkingEnabled = vinyanConfig.orchestrator.extensible_thinking?.enabled !== false;
      const et = vinyanConfig.orchestrator.extensible_thinking;
      if (et) {
        extensibleThinkingConfig = {
          thresholds: et.thresholds,
          auditSampleRate: et.audit_sample_rate,
        };
      }
      const gl = vinyanConfig.orchestrator.goalLoop;
      if (gl) {
        goalLoopConfig = {
          enabled: gl.enabled,
          maxOuterIterations: gl.maxOuterIterations,
          goalSatisfactionThreshold: gl.goalSatisfactionThreshold,
        };
      }
      if (vinyanConfig.orchestrator.agent_memory) {
        agentMemoryEnabled = vinyanConfig.orchestrator.agent_memory.enabled !== false;
      }
      if (vinyanConfig.orchestrator.critic) {
        criticHistoricalAdversaryEnabled = vinyanConfig.orchestrator.critic.historical_adversary_enabled === true;
      }
      const rp = vinyanConfig.orchestrator.replan;
      if (rp) {
        replanConfig = {
          enabled: rp.enabled,
          maxReplans: rp.maxReplans,
          tokenSpendCapFraction: rp.tokenSpendCapFraction,
          trigramSimilarityMax: rp.trigramSimilarityMax,
        };
      }
      const rl = vinyanConfig.orchestrator.reactiveLearning;
      if (rl) {
        reactiveLearningConfig = {
          enabled: rl.enabled,
          windowMs: rl.windowMs,
          minFailures: rl.minFailures,
        };
      }
      const sh = vinyanConfig.orchestrator.skillHints;
      if (sh) {
        skillHintsConfig = { enabled: sh.enabled, topK: sh.topK };
      }
      const agt = vinyanConfig.orchestrator.agentLoopGoalTermination;
      if (agt) {
        agentLoopGoalTerminationConfig = {
          enabled: agt.enabled,
          maxContinuations: agt.maxContinuations,
          continuationBudgetFraction: agt.continuationBudgetFraction,
          // Inherit threshold from goalLoop so both layers agree.
          goalSatisfactionThreshold: goalLoopConfig?.goalSatisfactionThreshold ?? 0.75,
        };
      }
      const dg = vinyanConfig.orchestrator.degradation;
      if (dg) {
        degradationStatusEnabled = dg.enabled !== false;
        degradationStatusTtlMs = dg.entry_ttl_ms;
      }
      const gg = vinyanConfig.orchestrator.goalGrounding;
      if (gg) {
        goalGroundingPolicy = {
          highRiskScore: gg.high_risk_score,
          longRunningBudgetMs: gg.long_running_budget_ms,
          elapsedCheckThresholdMs: gg.elapsed_check_threshold_ms,
          freshnessConfidenceFloor: gg.freshness_confidence_floor,
          driftSimilarityThreshold: gg.drift_similarity_threshold,
          extendedActionsEnabled: gg.extended_actions_enabled,
        };
      }
    }
    if (vinyanConfig.fleet) {
      fleetConfig = vinyanConfig.fleet;
    }
    if (vinyanConfig.streaming?.assistantDelta) {
      streamingAssistantDelta = true;
    }
  } catch {
    /* config loading is best-effort */
  }

  // Economy Operating System — cost tracking + budget enforcement
  let costLedger: CostLedger | undefined;
  let budgetEnforcer: BudgetEnforcer | undefined;
  let costPredictor: CostPredictor | undefined;
  let dynamicBudgetAllocator: DynamicBudgetAllocator | undefined;
  let economyConfig: EconomyConfig | undefined;
  let marketScheduler: MarketScheduler | undefined;
  try {
    const vinyanConfig = loadConfig(workspace);
    economyConfig = vinyanConfig.economy;
    if (economyConfig?.enabled && db) {
      costLedger = new CostLedger(db.getDb(), bus);
      const budgetConfig = economyConfig.budgets ?? { enforcement: 'warn' as const };
      budgetEnforcer = new BudgetEnforcer(budgetConfig, costLedger, bus);
      // Economy L2: cost prediction + dynamic budgets
      costPredictor = new CostPredictor(costLedger);
      dynamicBudgetAllocator = new DynamicBudgetAllocator(costLedger);
      // Economy L3: market scheduler — shared across engine-selector + sleep cycle
      if (economyConfig.market?.enabled) {
        // Phase-14 (Item 3): when DB is wired, back the persona overclaim
        // ledger with SQLite so penalty math survives orchestrator restarts.
        // Without DB the tracker stays in-memory only — same as Phase 12.
        const personaOverclaimStore = db ? new PersonaOverclaimStore(db.getDb()) : undefined;
        // Phase-15 Item 2: BidAccuracyTracker persistence — same pattern as
        // persona overclaim. Reuses the existing `bid_accuracy` table from
        // migration 001; no new migration needed.
        const bidAccuracyStore = db ? new BidAccuracyStore(db.getDb()) : undefined;
        marketScheduler = new MarketScheduler(economyConfig.market, bus, personaOverclaimStore, bidAccuracyStore);
      }
      // Economy L3→K2.1: settlement → trust ledger feedback loop
      if (providerTrustStore) {
        const trustStore = providerTrustStore;
        trackBusListener(
          bus.on('market:settlement_accurate', ({ provider, capability }) => {
            trustStore.recordOutcome(provider, true, capability ?? '*');
          }),
        );
        trackBusListener(
          bus.on('market:settlement_inaccurate', ({ provider, capability }) => {
            trustStore.recordOutcome(provider, false, capability ?? '*');
          }),
        );
      }
      // Economy L4: federation cost relay — broadcast costs to A2A peers
      if (economyConfig.federation?.cost_sharing_enabled) {
        const relay = new FederationCostRelay(bus);
        trackBusListener(
          bus.on('economy:cost_recorded', ({ taskId, computed_usd }) => {
            relay.broadcastCost({
              instanceId: 'local',
              taskId,
              computed_usd,
              rate_card_id: 'auto',
              cost_tier: 'billing',
              timestamp: Date.now(),
            });
          }),
        );
      }
      // Accounting/prediction/allocation are on by default; the market and
      // federation halves stay opt-in and are reported separately.
      console.log('[vinyan] Economy: cost accounting + prediction + dynamic budgets active');
    }
  } catch {
    /* economy wiring is best-effort */
  }

  // HMS: Hallucination Mitigation System config (disabled by default)
  let hmsConfig: import('../hms/hms-config.ts').HMSConfig | undefined;
  try {
    const vinyanConfig = loadConfig(workspace);
    if (vinyanConfig.hms?.enabled) {
      hmsConfig = vinyanConfig.hms;
      console.log('[vinyan] HMS: hallucination mitigation enabled');
    }
  } catch {
    /* HMS wiring is best-effort */
  }

  // Workflow approval gating — Phase E. Default 'auto' (approve short goals,
  // require approval for long-form). No-ops until a user wires the config.
  let workflowConfig: import('./workflow/approval-gate.ts').WorkflowConfig | undefined;
  try {
    const vinyanConfig = loadConfig(workspace);
    if (vinyanConfig.workflow) {
      workflowConfig = vinyanConfig.workflow;
    }
  } catch {
    /* workflow config is best-effort */
  }

  // Reasoning Engine registry — built unconditionally so the API/dashboard can
  // surface "what engines are available right now" even when the operator
  // hasn't added an `engines:` block to vinyan.json. Without this, the
  // dashboard's Engines page stayed empty until the first task ran (and even
  // then it only showed historical workerStore entries, not the live LLM
  // providers). Z3 / Human-ECP registration remains conditional on config.
  let engineRegistry = config.engineRegistry;
  if (!engineRegistry) {
    engineRegistry = ReasoningEngineRegistry.fromLLMRegistry(registry);
  }
  // Wire bus so the ecosystem coordinator (built below) AND the engine→worker
  // lifecycle listener (next) can observe registry events.
  engineRegistry.setBus(bus);

  // Live sync: every subsequent engineRegistry.register() / .deregister() call
  // emits on the bus, and this listener mirrors the change into workerStore.
  // Without it, engines added after autoRegisterWorkers ran (Z3, Human-ECP,
  // synthetic agents, etc.) would have no worker profile, and the dashboard
  // would surface them as phantom 'active' rows with no trust lifecycle.
  // Attach BEFORE the Z3/Human-ECP register() calls below so those flow
  // through the same path.
  let detachEngineLifecycle: (() => void) | undefined;
  if (workerStore) {
    const policy = config.workerBootstrapPolicy ?? 'grandfather';
    const probationMinTasks = fleetConfig?.probation_min_tasks ?? 30;
    const resolveBootstrapStatus = (workerId: string): 'active' | 'probation' => {
      if (policy === 'grandfather') return 'active';
      try {
        const stats = workerStore.getStats(workerId);
        return stats.totalTasks >= probationMinTasks ? 'active' : 'probation';
      } catch {
        return 'probation';
      }
    };
    detachEngineLifecycle = attachEngineLifecycleListener(engineRegistry, {
      workerStore,
      bus,
      allowlist: config.workerModelAllowlist ?? DEFAULT_WORKER_MODEL_ALLOWLIST,
      resolveBootstrapStatus,
    });
  }

  try {
    const vinyanConfig = loadConfig(workspace);
    const enginesConfig = vinyanConfig.engines;
    if (enginesConfig) {
      if (enginesConfig.z3?.enabled) {
        engineRegistry.register(new Z3ReasoningEngine({ z3Path: enginesConfig.z3.path }));
        console.log('[vinyan] Z3 Constraint Solver engine registered');
      }
      if (enginesConfig.human?.enabled) {
        engineRegistry.register(new HumanECPBridge({ bus, timeoutMs: enginesConfig.human.timeout_ms }));
        console.log('[vinyan] Human-in-the-Loop ECP bridge registered');
      }
      // Z3 / Human-ECP registrations above flowed through `engineRegistry.register`,
      // which fires `engine:registered` → the lifecycle listener creates the
      // worker entries automatically. No second autoRegisterWorkers call needed.
    }
  } catch {
    /* engine registration is best-effort */
  }

  // K2.5: MCP Client Pool — external tool access with oracle verification.
  //
  // Sources merged in this order (later overrides earlier per-server, but
  // FIELDS are preserved — vinyan.json overrides only the trust tier and the
  // command, never silently strips `args` that came from `.mcp.json`):
  //   1. `.mcp.json` / `.claude/mcp.json` (G11 — Claude Code drop-in compat)
  //   2. `vinyan.json` `network.mcp.client_servers` (Vinyan-native — used to
  //      upgrade trust tier for a server already declared in `.mcp.json`).
  //
  // Each source is read inside its own try/catch so a malformed `vinyan.json`
  // can't suppress an otherwise-valid `.mcp.json`, and vice versa (review
  // comment on PR #25:693).
  let mcpClientPool: MCPClientPool | undefined;
  try {
    const TRUST_MAP: Record<string, McpSourceZone> = {
      untrusted: 'remote',
      provisional: 'network',
      established: 'network',
      trusted: 'local',
    };

    // 1. .mcp.json — all entries default to 'untrusted' / 'remote' zone.
    let mcpJsonResult: ReturnType<typeof loadMcpJsonServers> = {
      servers: [],
      attemptedPaths: [],
      invalidPaths: [],
    };
    try {
      mcpJsonResult = loadMcpJsonServers(workspace);
    } catch (err) {
      console.warn(
        `[vinyan] .mcp.json read failed: ${err instanceof Error ? err.message : String(err)} — continuing without it`,
      );
    }

    // 1b. Plugin bundle manifest (.vinyan-plugin/plugin.json + thclaws compat) —
    // pure additive source, same default trust as .mcp.json. Concatenated AFTER
    // .mcp.json so bundle entries override raw .mcp.json on name conflict (a
    // bundle is the higher-level packaging unit and operators expect it to win
    // when the same server name appears in both).
    let bundleResult: ReturnType<typeof loadBundleManifests> = {
      bundles: [],
      attemptedPaths: [],
      invalidPaths: [],
      mcpServers: [],
    };
    try {
      bundleResult = loadBundleManifests(workspace);
    } catch (err) {
      console.warn(
        `[vinyan] plugin bundle read failed: ${err instanceof Error ? err.message : String(err)} — continuing without it`,
      );
    }
    // Merge .mcp.json entries with bundle-manifest entries; bundle wins on
    // name conflict (the curated packaging unit overrides raw .mcp.json).
    // Extracted to a pure helper so the precedence chain is unit-testable
    // without spinning up the full factory (review #38:761).
    const dedupedLoaded = dedupePreVinyanSources(mcpJsonResult.servers, bundleResult.mcpServers);

    // 2. vinyan.json — best-effort overrides on name conflict. Loaded in its
    // own try/catch so a malformed vinyan.json doesn't suppress earlier sources.
    let mcpConfig: { client_servers?: Array<{ name: string; command: string; trust_level?: string }> } | undefined;
    try {
      const vinyanConfig = loadConfig(workspace);
      mcpConfig = vinyanConfig.network?.mcp as typeof mcpConfig;
    } catch (err) {
      console.warn(
        `[vinyan] vinyan.json read failed: ${err instanceof Error ? err.message : String(err)} — using earlier sources only`,
      );
    }

    const serverConfigs = mergeMcpServerSources<McpSourceZone>(
      dedupedLoaded,
      mcpConfig?.client_servers ?? [],
      TRUST_MAP,
      'remote',
    ) as MCPServerConfig[];

    if (serverConfigs.length > 0) {
      mcpClientPool = new MCPClientPool(serverConfigs, bus);
      // Distinguish each input file in startup logs so operators aren't
      // misled about which config was actually read.
      const workspaceRoot = resolve(workspace);
      const toRel = (p: string) => {
        const rel = relative(workspaceRoot, p);
        // Guard: path escapes workspace (starts with ".." segment) or is on
        // a different drive (Windows: path.relative returns absolute path).
        return rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel) ? p : rel;
      };
      const mcpJsonPaths = Array.from(new Set(mcpJsonResult.attemptedPaths.map(toRel)));
      const bundlePaths = Array.from(new Set(bundleResult.attemptedPaths.map(toRel)));
      const sources: string[] = [];
      if (mcpJsonResult.servers.length > 0) {
        const label =
          mcpJsonPaths.length > 0
            ? `${mcpJsonPaths.join('+')}: ${mcpJsonResult.servers.length}`
            : `mcp.json: ${mcpJsonResult.servers.length}`;
        sources.push(label);
      }
      if (bundleResult.mcpServers.length > 0) {
        const label =
          bundlePaths.length > 0
            ? `${bundlePaths.join('+')}: ${bundleResult.mcpServers.length}`
            : `plugin.json: ${bundleResult.mcpServers.length}`;
        sources.push(label);
      }
      if (mcpConfig?.client_servers?.length) sources.push(`vinyan.json: ${mcpConfig.client_servers.length}`);
      console.log(`[vinyan] MCP Client Pool: ${serverConfigs.length} server(s) configured (${sources.join(', ')})`);
    }
  } catch {
    /* MCP client wiring is best-effort */
  }

  // Phase 7e: shared map holding MCP-adapted tools. Populated
  // asynchronously after `mcpClientPool.initialize()` resolves — the
  // factory does NOT block on remote MCP server readiness. Tasks that
  // run before init completes simply see an empty MCP surface.
  //
  // Both `ToolExecutor` and `agentLoopDeps.extraTools` hold a live
  // reference to this same map so the mutation is observable
  // everywhere it matters.
  const mcpToolMap = new Map<string, Tool>();

  // Ecosystem layer — runtime FSM + commitment ledger + department/team +
  // volunteer protocol + coordinator. Opt-in via `ecosystem.enabled` in
  // vinyan.json. Built before WorkerLifecycle so the helpfulness tiebreaker
  // (O4) can be wired into the promotion gate.
  //
  // Source of truth: docs/design/vinyan-os-ecosystem-plan.md
  let ecosystemBundle: EcosystemBundle | undefined;
  let ecosystemConfig: import('../config/schema.ts').VinyanConfig['ecosystem'] | undefined;
  // Dispatch-scoped facts registry — instantiated unconditionally so the
  // core-loop can register/unregister facts whether or not the ecosystem
  // bundle is built; the bundle's CommitmentBridge consumes the same
  // registry when ecosystem is enabled.
  const taskFactsRegistry = new TaskFactsRegistry();
  try {
    const vinyanConfigForEco = loadConfig(workspace);
    ecosystemConfig = vinyanConfigForEco.ecosystem;
    const effectiveEngineRegistry = engineRegistry ?? config.engineRegistry;
    if (db && ecosystemConfig?.enabled && effectiveEngineRegistry) {
      ecosystemBundle = buildEcosystem({
        db: db.getDb(),
        bus,
        workspace, // enables filesystem-backed team blackboard at <workspace>/.vinyan/teams
        departments: (ecosystemConfig.departments ?? []).map((d) => ({
          id: d.id,
          anchorCapabilities: d.anchor_capabilities,
          minMatchCount: d.min_match_count,
        })),
        // Production-wired: facts registered by core-loop.executeTask are
        // resolved here. The auction → commitment-bridge → ledger path is
        // now runtime-true; previously this returned `null` and silently
        // dropped every commitment.
        taskResolver: (id) => taskFactsRegistry.resolve(id),
        engineRoster: () => effectiveEngineRegistry.listEngines(),
        reconcileIntervalMs: ecosystemConfig.reconcile_interval_ms,
      });

      // Seed runtime FSM for every engine already in the registry so the
      // bridge + reconcile loop have something to observe. Guarded so
      // repeated factory calls (tests, re-init after crash recovery) do
      // not throw — crash-recovery flips Working→Standby at coordinator.start
      // above, so an engine that survived a restart reaches this block
      // already in `standby`.
      for (const eng of effectiveEngineRegistry.listEngines()) {
        const existing = ecosystemBundle.runtime.get(eng.id);
        if (!existing) {
          ecosystemBundle.runtime.register(eng.id);
        }
        const snap = ecosystemBundle.runtime.get(eng.id)!;
        if (snap.state === 'dormant') {
          ecosystemBundle.runtime.awaken(eng.id, 'boot');
          ecosystemBundle.runtime.markReady(eng.id, 'factory-init');
        } else if (snap.state === 'awakening') {
          ecosystemBundle.runtime.markReady(eng.id, 'factory-init');
        }
        // else: already standby/working — leave as-is.
      }

      ecosystemBundle.coordinator.start();
      console.log(
        `[vinyan] ecosystem: ${effectiveEngineRegistry.listEngines().length} engine(s) registered; ${ecosystemBundle.departments.listDepartments().length} department(s) seeded`,
      );
    }
  } catch (err) {
    console.warn(`[vinyan] ecosystem wiring skipped: ${(err as Error).message}`);
  }

  // Phase 4.2: Worker Lifecycle — deterministic state machine for worker governance.
  // Wired after the ecosystem so O4 helpfulness can feed the promotion gate.
  let workerLifecycle: WorkerLifecycle | undefined;
  if (workerStore) {
    workerLifecycle = new WorkerLifecycle({
      workerStore,
      bus,
      probationMinTasks: fleetConfig?.probation_min_tasks ?? 30,
      demotionWindowTasks: fleetConfig?.demotion_window_tasks ?? 30,
      demotionMaxReentries: fleetConfig?.demotion_max_reentries ?? 3,
      reentryCooldownSessions: fleetConfig?.reentry_cooldown_sessions ?? 50,
      ...(ecosystemBundle
        ? {
            helpfulnessCount: (workerId: string) =>
              ecosystemBundle!.helpfulness.get(workerId)?.deliveriesCompleted ?? 0,
          }
        : {}),
    });

    // Probation → active promotion must be reachable from one-shot CLI runs, not
    // only from the in-process sleep cycle (which needs 20 sessions in a single
    // process — unreachable for `vinyan run`). Evaluate persisted trace evidence
    // at startup using the same Wilson-LB gate the sleep cycle applies.
    try {
      for (const worker of workerStore.findByStatus('probation')) {
        workerLifecycle.evaluatePromotion(worker.id);
      }
    } catch (err) {
      console.warn(
        `[vinyan] startup worker promotion sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Unified profile layer — local oracle lifecycle (A7 loop).
  // Registers each oracle observed by OracleAccuracyStore as `probation` so it
  // must earn `active` from resolved-verdict accuracy. Read-only at this step
  // (gate.ts and routing don't yet consult the profile store).
  let localOracleProfileStore: LocalOracleProfileStore | undefined;
  let localOracleLifecycle: ProfileLifecycle<LocalOracleProfile> | undefined;
  if (db && oracleAccuracyStore) {
    localOracleProfileStore = new LocalOracleProfileStore(db.getDb());
    const localOracleGates = new LocalOracleGates({ accuracyStore: oracleAccuracyStore });
    localOracleLifecycle = new ProfileLifecycle<LocalOracleProfile>({
      kind: 'oracle-local',
      store: localOracleProfileStore,
      gates: localOracleGates,
      bus,
    });
    // Bootstrap: seed a probation profile for every oracle already observed.
    // New oracles register themselves lazily via ensureProfile on first use.
    for (const name of oracleAccuracyStore.listDistinctOracleNames()) {
      localOracleProfileStore.ensureProfile(name, 'probation');
    }
  }

  // Hoisted so FleetRegistry can unify remote-oracle view with worker and
  // local oracle views. The InstanceCoordinator block below reuses this
  // instance instead of constructing its own.
  const oracleProfileStore = db ? new OracleProfileStore(db.getDb()) : undefined;

  // FleetRegistry — unified read API over every profile store. Consumed by
  // phases (wired in Step 4). Currently read-only; construction order is
  // independent of routing.
  const fleetRegistry = new FleetRegistry({
    workerStore,
    oraclePeerStore: oracleProfileStore,
    localOracleProfileStore,
  });

  // Phase 2 managers
  const skillManager = skillStore ? new SkillManager({ skillStore, workspace }) : undefined;
  const shadowRunner = shadowStore ? new ShadowRunner({ shadowStore, workspace }) : undefined;
  const sleepCycleRunner =
    patternStore && traceStore
      ? new SleepCycleRunner({
          traceStore,
          patternStore,
          skillManager,
          ruleStore,
          bus,
          workerStore,
          workerLifecycle,
          localOracleProfileStore,
          localOracleLifecycle,
          agentProposalStore,
          costLedger,
          costRuleGeneration: economyConfig?.patterns?.generate_rules ?? false,
          marketScheduler,
          // Phase C2: rebuild `<workspace>/.vinyan/knowledge-index.md` at the
          // end of every cycle so the catalog stays current with code drift.
          knowledgeIndexWorkspace: workspace,
          // T5 — `parameterStore` is wired later in this factory (declaration
          // order pre-dates T5). The store is attached via
          // `attachParameterStore` immediately after construction below.
        })
      : undefined;

  // Shadow: startup recovery (A6 crash-safety)
  if (shadowRunner) {
    const recovered = shadowRunner.recover();
    if (recovered > 0) console.warn(`[vinyan] Recovered ${recovered} stale shadow jobs`);
  }

  // Crash Recovery: checkpoint store + startup recovery
  let taskCheckpoint: TaskCheckpointStore | undefined;
  if (db) {
    taskCheckpoint = new TaskCheckpointStore(db.getDb());
    const interrupted = taskCheckpoint.findDispatched();
    if (interrupted.length > 0) {
      console.warn(`[vinyan] Found ${interrupted.length} interrupted task(s) from previous session`);
      for (const task of interrupted) {
        taskCheckpoint.abandon(task.taskId);
        try {
          const input = JSON.parse(task.inputJson);
          bus.emit('task:recovered', { taskId: task.taskId, input, abandoned: true });
        } catch {
          // Malformed checkpoint — just abandon
        }
      }
    }
    // Periodic cleanup: remove completed/failed/abandoned checkpoints older than 24h
    taskCheckpoint.cleanup(24 * 60 * 60 * 1000);
  }

  const perception = new PerceptionAssemblerImpl({ workspace, worldGraph });
  const selfModel = db
    ? new CalibratedSelfModel({ traceStore, db: db.getDb(), bus })
    : (() => {
        console.warn('[vinyan] SQLite unavailable — using static self-model (no calibration)');
        return new SelfModelStub();
      })();
  const riskRouter = new RiskRouterImpl(
    depVerify,
    workspace,
    routingThresholds,
    'getEpistemicSignal' in selfModel ? (selfModel as CalibratedSelfModel) : undefined,
  );
  const decomposer =
    registry.listProviders().length > 0
      ? new TaskDecomposerImpl({ registry })
      : (() => {
          console.warn('[vinyan] No LLM providers — using single-node task decomposition');
          return new TaskDecomposerStub();
        })();
  // A6: Start LLM proxy for credential isolation when subprocess workers run.
  // Default ON when subprocess mode is on; explicit `llmProxy: false` opts out.
  let llmProxy: import('./llm/llm-proxy.ts').LLMProxyServer | undefined;
  const subprocessEnabled = config.useSubprocess ?? true;
  const llmProxyEnabled = (config.llmProxy ?? true) && subprocessEnabled;
  if (llmProxyEnabled) {
    llmProxy = startLLMProxy(registry);
  }
  const workerPool = new WorkerPoolImpl({
    registry,
    engineRegistry: engineRegistry ?? config.engineRegistry,
    workspace,
    useSubprocess: config.useSubprocess ?? true, // A1/A6: subprocess isolation by default
    proxySocketPath: llmProxy?.socketPath,
    bus,
    streaming: streamingAssistantDelta,
    runtimeStateManager: ecosystemBundle?.runtime,
  });
  const oracleGate = config.oracleGate ?? new OracleGateAdapter(workspace);
  const traceCollector = new TraceCollectorImpl(worldGraph, traceStore, bus);
  if (costLedger) {
    traceCollector.setEconomyDeps(costLedger, economyConfig?.rate_cards, bus);
  }
  const toolExecutor = new ToolExecutor(undefined, config.commandApprovalGate);

  // W2: optional plugin subsystem. Gated on `config.plugins.enabled` — OFF
  // by default so existing callers (and all existing tests) see a bit-for-
  // bit identical orchestrator shape. When ON, this kicks off an async
  // init that builds the PluginRegistry, registers DefaultMemoryProvider,
  // adds the three SKILL.md tools, runs external plugin discovery, and
  // builds the messaging-adapter lifecycle manager. The init promise is
  // surfaced as `orchestrator.pluginsReady`. Failures bubble up as
  // `pluginWarnings` — the host remains bootable either way.
  let pluginRegistry: PluginRegistry | undefined;
  let messagingLifecycle: MessagingAdapterLifecycleManager | undefined;
  let pluginWarnings: readonly string[] = [];
  let pluginsReady: Promise<PluginInitResult> | undefined;
  // W3 H3: NL-cron runner. Constructed once plugins resolve (needs lifecycle
  // for reply routing). Fires scheduled tasks through the same executeTask
  // converger — governance stays identical (A3).
  let scheduleRunnerHandle: ScheduleRunnerHandle | undefined;
  // Deferred executeTask holder — the gateway dispatcher needs a closure that
  // reaches the orchestrator's `executeTask`, but the orchestrator object
  // isn't built until much later in this function. We close over a mutable
  // slot and fill it synchronously immediately after the orchestrator is
  // constructed (before any adapter's `startAll()` can fire). A dispatch
  // arriving before wiring completes throws — a bug, not a race, so loud is
  // correct.
  let orchestratorExecuteTask: ((input: TaskInput) => Promise<TaskResult>) | null = null;
  const deferredExecuteTask = async (input: TaskInput): Promise<TaskResult> => {
    if (!orchestratorExecuteTask) {
      throw new Error('gateway dispatcher invoked executeTask before orchestrator ready');
    }
    return orchestratorExecuteTask(input);
  };
  try {
    const vinyanConfigForPlugins = loadConfig(workspace);
    const pluginsCfg = vinyanConfigForPlugins.plugins;
    if (pluginsCfg?.enabled && db) {
      // Tool registry view — the Map is mutated by registerSkillTools inside
      // plugin-init; once init resolves we forward the entries into the live
      // ToolExecutor so `executeProposedTools` can dispatch them.
      const pluginToolRegistry = new Map<string, Tool>();
      const vinyanHome = process.env['VINYAN_HOME'] ?? join(process.env['HOME'] ?? workspace, '.vinyan');
      pluginsReady = initializePlugins({
        db: db.getDb(),
        profile: 'default',
        bus,
        toolRegistry: pluginToolRegistry,
        pluginConfig: pluginsCfg,
        gatewayConfig: vinyanConfigForPlugins.gateway,
        executeTask: deferredExecuteTask,
        vinyanHome,
        profileRoot: workspace,
      })
        .then((result) => {
          pluginRegistry = result.registry;
          messagingLifecycle = result.lifecycle;
          pluginWarnings = result.warnings;
          for (const [name, tool] of pluginToolRegistry) {
            toolExecutor.registerTool(name, tool);
          }
          return result;
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          pluginWarnings = [`plugin init failed: ${msg}`];
          throw err;
        });
    }
  } catch {
    /* plugin wiring is best-effort */
  }

  // Phase 7e: kick off MCP pool initialization now that `oracleGate`
  // exists. This is fire-and-forget — `buildMcpToolMap` populates the
  // shared `mcpToolMap` which both the executor and the agent loop
  // reference by value. Failures are logged but never fatal.
  if (mcpClientPool) {
    const pool = mcpClientPool;
    pool
      .initialize()
      .then(() => buildMcpToolMap(pool, oracleGate, workspace))
      .then((built) => {
        for (const [name, tool] of built) {
          mcpToolMap.set(name, tool);
          toolExecutor.registerTool(name, tool);
        }
        if (built.size > 0) {
          console.log(
            `[vinyan] MCP tools registered: ${built.size} tool(s) across ${pool.listServers().length} server(s)`,
          );
        }
      })
      .catch((err) => {
        console.warn(`[vinyan] MCP tool discovery failed: ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  // WP-2: LLM-as-Critic — instantiate when a provider is available (A1: separate from generator)
  const criticProvider = registry.selectByTier('powerful') ?? registry.selectByTier('balanced');
  const baselineCritic = criticProvider ? new LLMCriticImpl(criticProvider) : undefined;

  // T3 (Yinyan critic-augmented verification): A1 cross-family check.
  // Compare the critic provider against the runtime generator provider
  // (the same one selected for L2+ worker dispatch). When both share a
  // vendor family, emit `console.warn` + a governance-provenance audit
  // entry — the soft enforcement policy chosen for PR #47 land time.
  // Promotion to a hard throw is a follow-up after one week of
  // provenance observation.
  if (criticProvider) {
    const generatorProvider =
      registry.selectByTier('balanced') ?? registry.selectByTier('powerful') ?? registry.selectByTier('fast');
    if (generatorProvider) {
      const outcome = checkCrossFamily(generatorProvider, criticProvider);
      if (outcome.kind === 'warn') {
        console.warn(`[vinyan] ${outcome.message}`);
        bus?.emit('critic:cross_family_violation', {
          generatorId: generatorProvider.id,
          criticId: criticProvider.id,
          family: outcome.criticFamily,
          policy: 'warn',
        });
      }
    }
  }

  // Book-integration Wave 2.1: Architecture Debate Mode — 3-agent critic
  // hardening. Wired as a DebateRouterCritic that delegates to the baseline
  // critic by default and fires the 3-agent debate only when the risk-based
  // trigger rule in shouldDebate() says so (A3: deterministic selection).
  //
  // Seat allocation: advocate + architect get the 'powerful' tier because
  // they need to reason over the full proposal; counter gets 'balanced'
  // because its job is to *generate* attack candidates and quality there
  // is mostly about breadth, not precision. If only one tier is available
  // the debate collapses to three calls on the same provider — still
  // A1-compliant because each call runs with its own prompt and context,
  // but the epistemic diversity is weaker and observability should flag it.
  let criticEngine = config.criticEngine ?? baselineCritic;
  if (!config.criticEngine && baselineCritic) {
    const advocateProvider = registry.selectByTier('powerful') ?? registry.selectByTier('balanced') ?? criticProvider;
    const counterProvider = registry.selectByTier('balanced') ?? registry.selectByTier('fast') ?? advocateProvider;
    const architectProvider = registry.selectByTier('powerful') ?? registry.selectByTier('balanced') ?? criticProvider;

    if (advocateProvider && counterProvider && architectProvider) {
      const debateCritic = new ArchitectureDebateCritic({
        advocate: advocateProvider,
        counter: counterProvider,
        architect: architectProvider,
      });
      // Wave 5 observability: pass the bus so the router can emit
      // `critic:debate_fired` when the debate path is chosen. Dashboards
      // and Economy OS use this to track debate spending separately.
      //
      // Wave 5.7a: also wire a per-task DebateBudgetGuard (default
      // maxPerTask: 1). If a task's inner retry loop would fire the
      // debate more than once, the guard denies the second+ attempts
      // and falls through to the baseline critic. The cap is a
      // conservative default that prevents runaway Opus×3 spend on a
      // single task. Operators that want a different cap can override
      // via config.debateMaxPerTask.
      const budgetGuard = new DebateBudgetGuard({
        maxPerTask: config.debateMaxPerTask ?? 1,
        ...(config.debateMaxPerDay !== undefined ? { maxPerDay: config.debateMaxPerDay } : {}),
        ...(bus ? { bus } : {}),
      });
      criticEngine = new DebateRouterCritic(baselineCritic, debateCritic, {
        bus,
        budgetGuard,
      });
    }
  }

  // Phase-15 Item 1: now that `criticEngine` is final, attach the
  // SkillImporter to the LocalHubAcquirer. No-op when `skills.discovery`
  // is unconfigured or `adapter === 'none'` — see helper for the rules.
  if (skillDiscoveryWiring && criticEngine && skillAcquirer instanceof LocalHubAcquirer) {
    try {
      skillDiscoveryWiring.attachImporter(skillAcquirer, criticEngine);
    } catch {
      /* importer attach is best-effort — acquirer remains local-only on failure */
    }
  }

  // WP-3: TestGenerator — generative verification at L2+ (A1: separate LLM call from generator)
  const testGenProvider = registry.selectByTier('balanced') ?? registry.selectByTier('powerful');
  const testGenerator = testGenProvider ? new LLMTestGeneratorImpl(testGenProvider, workspace) : undefined;

  // STU Layer 2: Understanding engine — fast tier, budget-gated semantic intent extraction
  const understandingProvider = registry.selectByTier('fast') ?? registry.selectByTier('balanced');
  const understandingEngine = understandingProvider ? new UnderstandingEngine(understandingProvider) : undefined;

  // Remediation engine — tool-uses tier for structured output / problem-solving
  const remediationProvider =
    registry.selectByTier('tool-uses') ?? registry.selectByTier('fast') ?? registry.selectByTier('balanced');
  const remediationEngine = remediationProvider ? new RemediationEngine(remediationProvider) : undefined;

  // Startup logging — confirm active components (P3.0 Gap 7)
  const components = [
    `self-model: ${selfModel.constructor.name}`,
    `decomposer: ${decomposer.constructor.name}`,
    `critic: ${criticEngine ? 'enabled' : 'disabled'}`,
    `test-gen: ${testGenerator ? 'enabled' : 'disabled'}`,
    `llm-providers: ${registry.listProviders().length}`,
    `skills: ${skillManager ? 'enabled' : 'disabled'}`,
    `shadow: ${shadowRunner ? 'enabled' : 'disabled'}`,
    `sleep-cycle: ${sleepCycleRunner ? 'enabled' : 'disabled'}`,
    `rules: ${ruleStore ? 'enabled' : 'disabled'}`,
  ];
  console.log(`[vinyan] Orchestrator initialized — ${components.join(', ')}`);

  // Phase 4: Capability-based worker selector
  let workerSelector: WorkerSelector | undefined;
  let capabilityModel: CapabilityModel | undefined;
  if (workerStore && db) {
    capabilityModel = new CapabilityModel({
      db: db.getDb(),
      minTraces: 5,
      negativeCapabilityThreshold: 0.6,
    });
    const defaultGateThresholds: DataGateThresholds = {
      sleep_cycle_min_traces: 100,
      sleep_cycle_min_task_types: 5,
      skill_min_patterns: 1,
      skill_min_sleep_cycles: 1,
      evolution_min_traces: 200,
      evolution_min_active_skills: 1,
      evolution_min_sleep_cycles: 3,
      fleet_min_active_workers: 2,
      fleet_min_worker_trace_diversity: 2,
      thinking_calibration_min_traces: 50,
      thinking_uncertainty_min_traces: 200,
      thinking_uncertainty_min_task_types: 5,
    };
    workerSelector = new WorkerSelector({
      workerStore,
      capabilityModel,
      bus,
      epsilonWorker: fleetConfig?.epsilon_worker ?? 0.1,
      diversityCapPct: fleetConfig?.diversity_cap_pct ?? 0.7,
      gateStats: () => ({
        traceCount: traceStore?.count() ?? 0,
        distinctTaskTypes: traceStore?.countDistinctTaskTypes() ?? 0,
        patternsExtracted: patternStore?.count() ?? 0,
        activeSkills: skillStore?.countActive() ?? 0,
        sleepCyclesRun: patternStore?.countCycleRuns() ?? 0,
        activeWorkers: workerStore.countActive(),
        workerTraceDiversity: workerStore.countDistinctWorkerIds(),
        thinkingTraceCount: traceStore?.countWithThinking?.() ?? 0,
        thinkingDistinctTaskTypes: traceStore?.countDistinctThinkingTaskTypes?.() ?? 0,
      }),
      gateThresholds: defaultGateThresholds,
      // Economy L2: wire cost-aware scoring when economy is enabled
      costPredictor,
      budgetEnforcer,
      // Unified profile: read-only view for probation-aware exploration.
      fleetRegistry,
    });
  }

  // Agent Context Layer + Living Agent Soul: create builder, updater, evolution, and soul components.
  // Hoisted out of the `if (agentContextStore)` block so agentLoopDeps (built
  // later) can reference them — subprocess agent dispatch needs the same
  // registries the in-process path uses to inject persona.
  let agentContextUpdater: AgentContextUpdater | undefined;
  let agentContextBuilder: AgentContextBuilder | undefined;
  let soulStore: SoulStore | undefined;
  if (agentContextStore) {
    // Create the soul store FIRST so context-builder can read from it.
    // Narrative sections (persona, antiPatterns, etc.) are sourced from
    // soul.md after migration 041 — soul is the authoritative home.
    soulStore = new SoulStore(workspace);

    agentContextBuilder = new AgentContextBuilder({
      agentContextStore,
      capabilityModel,
      db: db?.getDb(),
      soulStore,
    });
    workerPool.setAgentContextBuilder(agentContextBuilder);
    workerPool.setSoulStore(soulStore);

    // Soul reflector uses tool-uses tier (cheap: haiku ~$0.001/call) for reflection
    const reflectionProvider = registry.selectByTier('tool-uses');
    const soulReflector = reflectionProvider
      ? new SoulReflector({ provider: reflectionProvider, soulStore, agentContextStore })
      : undefined;

    agentContextUpdater = new AgentContextUpdater({
      agentContextStore,
      capabilityModel,
      soulReflector,
    });

    const agentEvolution = new AgentEvolution({
      agentContextStore,
      capabilityModel,
      soulReflector,
      soulStore,
      db: db?.getDb(),
    });

    // Wire agent evolution into sleep cycle runner
    if (sleepCycleRunner) {
      sleepCycleRunner.setAgentEvolution(agentEvolution);
    }
  }

  // Phase 5: Instance Coordinator (PH5.8) — cross-instance task delegation
  let instanceCoordinator: InstanceCoordinator | undefined;
  let federationBudgetPool: FederationBudgetPool | undefined;
  try {
    const vinyanConfig = loadConfig(workspace);
    const instancesConfig = vinyanConfig.network?.instances;
    if (instancesConfig?.enabled && instancesConfig.peers?.length) {
      // Economy L4: create federation budget pool when federation economy is enabled
      if (economyConfig?.federation?.cost_sharing_enabled) {
        const fraction = economyConfig.federation.shared_pool_fraction ?? 0.1;
        federationBudgetPool = new FederationBudgetPool(fraction, bus);
        const budgetPool = federationBudgetPool;
        // Contribute to pool from local task completions
        trackBusListener(
          bus.on('economy:cost_recorded', ({ computed_usd }) => {
            budgetPool.contribute(computed_usd);
          }),
        );
      }
      instanceCoordinator = new InstanceCoordinator({
        peerUrls: instancesConfig.peers.map((p: { url: string }) => p.url),
        instanceId: crypto.randomUUID(),
        profileStore: oracleProfileStore,
        bus,
        federationBudgetPool,
      });
    }
  } catch {
    /* instance coordinator wiring is best-effort */
  }

  // Approval Gate (A6: human-in-the-loop for high-risk tasks)
  // R5: when DB is available, wire the durable ledger so pending /
  // resolved / timed_out approvals survive process restart and audit
  // replay can reconstruct the full lifecycle.
  const approvalLedgerStore: ApprovalLedgerStore | undefined = db ? new ApprovalLedgerStore(db.getDb()) : undefined;
  const approvalGate = new ApprovalGateImpl(bus, approvalLedgerStore ? { ledger: approvalLedgerStore } : undefined);

  // External Coding CLI (Claude Code / GitHub Copilot) — controller +
  // workflow strategy. Always constructed so:
  //   1. The deterministic intent classifier can route to it.
  //   2. The API server can mount /api/v1/coding-cli/* without an extra
  //      bootstrap dance.
  //   3. Missing binaries surface as `unsupported-capability` honestly
  //      (A9) rather than silently failing as shell errors.
  // Adapter detection runs lazily on first use; constructing them here is
  // a pure object allocation (no subprocess spawned).
  let codingCliController: ExternalCodingCliController | undefined;
  let codingCliStrategy: CodingCliWorkflowStrategy | undefined;
  let codingCliStoreInstance: CodingCliStore | undefined;
  // Test-only override path: when the caller explicitly disabled the
  // strategy (`null`) we leave both controller and strategy undefined —
  // the core-loop dispatch will surface the unsupported-capability outcome,
  // which is the exact path we want to exercise. When the override is a
  // real instance (test fake), use it without constructing the production
  // adapters.
  if (config.codingCliStrategyOverride !== undefined) {
    if (config.codingCliStrategyOverride !== null) {
      codingCliStrategy = config.codingCliStrategyOverride;
    }
  } else {
    try {
      if (db) {
        codingCliStoreInstance = new CodingCliStore(db.getDb());
      }
      const cliConfig = CodingCliConfigSchema.parse({
        permissions: loadConfig(workspace).codingCli?.permissions,
      });
      codingCliController = new ExternalCodingCliController({
        bus,
        approvalGate,
        config: cliConfig,
        adapters: [new ClaudeCodeAdapter(), new GitHubCopilotAdapter()],
        store: codingCliStoreInstance,
      });
      codingCliStrategy = new CodingCliWorkflowStrategy(codingCliController);
    } catch {
      /* coding-cli wiring is best-effort — leave undefined and the
       * pre-classifier surfaces an unsupported-capability outcome */
    }
  }

  // Forward Predictor (A7: prediction error as learning signal)
  let forwardPredictor: import('./forward-predictor-types.ts').ForwardPredictor | undefined;
  let predictionLedger: PredictionLedger | undefined;
  try {
    const vinyanConfig = loadConfig(workspace);
    const fpConfig = vinyanConfig.orchestrator?.forward_predictor;
    if (fpConfig?.enabled && db) {
      migratePredictionLedgerSchema(db.getDb());
      predictionLedger = new PredictionLedger(db.getDb());
      forwardPredictor = new ForwardPredictorImpl({
        selfModel,
        ledger: predictionLedger,
        worldGraph,
        config: fpConfig,
        fileStatsCache: new FileStatsCache(),
        percentileCache: new PercentileCache(),
      });
    }
  } catch {
    /* forward predictor wiring is best-effort */
  }

  // Monitoring — Self-Improving Autonomy modules. Pure in-memory observers
  // that watch each trace and emit `monitoring:*` events. They never block
  // the pipeline — Phase Learn calls them in best-effort try/catch.
  // Drift detection is stateless and does not need a dep — it's invoked
  // inline in Phase Learn.
  const oracleEMACalibrator = new OracleEMACalibrator({ bus });
  // Single-shot gate wiring — consolidates accuracy store, EMA calibrator,
  // bus, and local-oracle profile store into one module-level injection.
  setGateDeps({
    oracleAccuracyStore,
    oracleEMACalibrator,
    bus,
    localOracleProfileStore,
  });
  const regressionMonitor = new RegressionMonitor({ bus });

  // Update AgentProfile declared capabilities now that all components are wired.
  // Advertised to peers via A2A agent card.
  if (agentProfileStore) {
    try {
      // Oracle names come from the loaded vinyan config (the enabled oracles)
      const cfg = loadConfig(workspace);
      const oracleNames = Object.entries(cfg.oracles ?? {})
        .filter(([, o]) => (o as { enabled?: boolean }).enabled !== false)
        .map(([name]) => name);
      const engineIds = (config.engineRegistry ?? engineRegistry)?.listEngines()?.map((e) => e.id) ?? [];
      const mcpServerIds = mcpClientPool?.listServers() ?? [];
      const caps = collectDeclaredCapabilities({ oracleNames, engineIds, mcpServerIds });
      agentProfileStore.updateCapabilities(caps);
      // Refresh in-memory reference to include capabilities
      if (agentProfile) agentProfile = agentProfileStore.get() ?? agentProfile;
    } catch (err) {
      console.warn('[vinyan] AgentProfile capability update failed:', err);
    }
  }

  // Multi-agent: load specialist registry (vinyan.json agents[] + built-in defaults
  // + Round F: `.claude/agents/<id>/AGENT.md` markdown loader for Claude Code
  // drop-in compat). vinyan.json wins on id conflict — markdown loader merges
  // first, then config agents override.
  //
  // Pre-resolve skills synchronously so `getDerivedCapabilities` can compose
  // base + bound + acquired skills into the persona's effective claim list.
  // Without this, `loadedSkills` stays empty and skill bodies never reach
  // the LLM prompt — the smoking gun that kept the entire skill subsystem
  // inert across Phases 1-15.5.
  const skillResolverResult = buildSyncSkillResolver(join(workspace, '.vinyan', 'skills'));
  if (skillResolverResult.loadedCount > 0) {
    console.log(`[vinyan] Skill resolver: ${skillResolverResult.loadedCount} skill(s) loaded from .vinyan/skills/`);
  }
  if (skillResolverResult.failedIds.length > 0) {
    console.warn(
      `[vinyan] Skill resolver: ${skillResolverResult.failedIds.length} skill(s) failed to parse: ${skillResolverResult.failedIds.join(', ')}`,
    );
  }
  const registryOptions = {
    skillResolver: skillResolverResult.resolver,
    enableSkillComposition: true,
  };
  let agentRegistry: ReturnType<typeof loadAgentRegistry> | undefined;
  try {
    const vinyanCfg = loadConfig(workspace);
    const mdScan = scanAgentMarkdown(workspace);
    const mergedConfigs: AgentSpecConfig[] = [...mdScan.entries.map((e) => e.config), ...(vinyanCfg.agents ?? [])];
    agentRegistry = loadAgentRegistry(workspace, mergedConfigs, soulsByIdFrom(mdScan.entries), registryOptions);
    if (mdScan.entries.length > 0) {
      console.log(`[vinyan] Agent registry: ${mdScan.entries.length} agent(s) loaded from .claude/agents/`);
    }
  } catch (err) {
    console.warn('[vinyan] Agent registry load failed, using built-in defaults:', err);
    agentRegistry = loadAgentRegistry(workspace, undefined, undefined, registryOptions);
  }
  // Thread registry into WorkerPool so dispatch can resolve agentProfile + peers
  if (agentRegistry) workerPool.setAgentRegistry(agentRegistry);
  // Phase-6: hand the worker pool the runtime skill acquirer so it can fill
  // persona capability gaps from the local artifact store before dispatch.
  workerPool.setSkillAcquirer(skillAcquirer);

  // Hybrid skill redesign — Claude-Code-style simple skill layer. Default
  // mode='simple' surfaces dropped-in `~/.vinyan/skills/<name>/SKILL.md`
  // files immediately in the system prompt without going through the heavy
  // ACL/tier/auction pipeline. mode='epistemic' disables this layer in favor
  // of the historical stack; mode='both' keeps both active. The watcher
  // self-refreshes the registry as files change.
  const skillsCfg = (
    loadConfig(workspace) as {
      skills?: {
        mode?: string;
        simple?: {
          enabled?: boolean;
          user_dir?: string;
          project_dir?: string;
          watcher_debounce_ms?: number;
          match_threshold?: number;
          match_top_k?: number;
        };
      };
    }
  ).skills;
  const skillsMode = skillsCfg?.mode ?? 'simple';
  const simpleEnabled = skillsCfg?.simple?.enabled ?? true;
  let simpleSkillRegistry: SimpleSkillRegistry | undefined;
  if (simpleEnabled && (skillsMode === 'simple' || skillsMode === 'both')) {
    simpleSkillRegistry = createSimpleSkillRegistry({
      workspace,
      ...(skillsCfg?.simple?.user_dir !== undefined ? { userSkillsDir: skillsCfg.simple.user_dir } : {}),
      ...(skillsCfg?.simple?.project_dir !== undefined ? { projectSkillsDir: skillsCfg.simple.project_dir } : {}),
      ...(skillsCfg?.simple?.watcher_debounce_ms !== undefined
        ? { watcherDebounceMs: skillsCfg.simple.watcher_debounce_ms }
        : {}),
      watch: true,
    });
    const matcherOpts: { threshold?: number; topK?: number } = {};
    if (skillsCfg?.simple?.match_threshold !== undefined) matcherOpts.threshold = skillsCfg.simple.match_threshold;
    if (skillsCfg?.simple?.match_top_k !== undefined) matcherOpts.topK = skillsCfg.simple.match_top_k;
    workerPool.setSimpleSkillRegistry(simpleSkillRegistry, matcherOpts);
    if (simpleSkillRegistry.getAll().length > 0) {
      console.log(
        `[vinyan] Simple skills: ${simpleSkillRegistry.getAll().length} loaded (mode='${skillsMode}'). Matcher: threshold=${matcherOpts.threshold ?? 0.15} topK=${matcherOpts.topK ?? 3}.`,
      );
    }
  }

  // Heavy skill artifact store — shared by the tier/scope promoters, the
  // autonomous skill creator, AND the API server's unified skill catalog.
  // Hoisted to factory scope so all four consumers see the same on-disk
  // root and the API can list/read SKILL.md without re-instantiating.
  const skillArtifactStore = new SkillArtifactStore({ rootDir: join(workspace, '.vinyan', 'skills') });

  // Phase 2: rule-first AgentRouter — pre-routes tasks to specialists deterministically.
  // Constructed alongside the registry so it sees the same roster.
  const agentRouter = agentRegistry ? createAgentRouter({ registry: agentRegistry }) : undefined;
  if (agentRegistry && sleepCycleRunner) sleepCycleRunner.setAgentRegistry(agentRegistry);
  // Phase-7: hook the skill promoter into the sleep cycle so acquired→bound
  // promotion runs on the same schedule as agent evolution. Requires
  // agentRegistry + skillOutcomeStore — both come from the DB-backed path.
  if (sleepCycleRunner && agentRegistry && skillOutcomeStore) {
    sleepCycleRunner.setSkillPromoter({
      skillOutcomeStore,
      workspace,
      registry: agentRegistry,
    });
  }

  // Phase A3-followup: role-protocol step EMA mining hook. Sleep-cycle
  // reads `role_protocol_run` rows once per cycle for each registered
  // protocol id and emits `role-protocol:step_ema` per qualifying
  // tuple. Defer to the registry list at wire time so any built-in
  // protocols added by `registerBuiltinProtocols()` are picked up.
  if (sleepCycleRunner && roleProtocolRunStore) {
    sleepCycleRunner.setRoleProtocolEma({
      runStore: roleProtocolRunStore,
      protocolIds: listRoleProtocolIds(),
      bus,
    });
  }

  // Phase-15 (Item 4): hook the skill TIER graduation promoter alongside
  // the scope promoter. Distinct concerns — scope = acquired↔bound; tier
  // = speculative↔deterministic. Both share the same outcome store but
  // operate on different SKILL.md fields. Requires DB for the trust
  // ledger; safely skipped when DB or skillOutcomeStore absent.
  if (sleepCycleRunner && agentRegistry && skillOutcomeStore && db) {
    try {
      const ledger = new SkillTrustLedgerStore(db.getDb());
      sleepCycleRunner.setSkillTierPromoter({
        skillOutcomeStore,
        registry: agentRegistry,
        artifactStore: skillArtifactStore,
        ledger,
        profile: 'default',
      });
    } catch {
      /* tier graduation wiring is best-effort — startup proceeds without it */
    }
  }

  // Hybrid skill redesign — wire the simple → heavy bridge when mode='both'.
  // Both layers must be active for graduation to make sense: 'simple' alone
  // has no heavy stack to promote into; 'epistemic' alone has no simple
  // skills to source from. The promoter runs every sleep cycle.
  if (sleepCycleRunner && skillOutcomeStore && db && simpleSkillRegistry && skillsMode === 'both') {
    try {
      const bridgeLedger = new SkillTrustLedgerStore(db.getDb());
      sleepCycleRunner.setSimpleSkillPromoter({
        registry: simpleSkillRegistry,
        outcomeStore: skillOutcomeStore,
        artifactStore: skillArtifactStore,
        ledger: bridgeLedger,
        profile: 'default',
      });
    } catch {
      /* bridge wiring is best-effort — startup proceeds without it */
    }
  }

  // Phase-14 (Item 2): wire the AutonomousSkillCreator into the sleep cycle.
  // Phase 10 shipped the scheduling hook but left it inert pending an LLM-
  // backed DraftGenerator + a critic from a different engine (A1). Both are
  // available now: the LLM draft generator wraps the registry's `balanced`
  // provider; the critic reuses the existing `criticEngine`.
  //
  // Refused at construction when only one provider is available — A1 forbids
  // generator and critic sharing an engine, and we'd rather skip the path
  // than violate the invariant. Skip is logged via console.warn (no bus
  // event needed; the sleep-cycle hook stays inert as in Phase 10).
  if (
    sleepCycleRunner &&
    agentRegistry &&
    skillOutcomeStore &&
    skillStore &&
    predictionLedger &&
    criticEngine &&
    oracleGate
  ) {
    const generatorProvider =
      registry.selectByTier('balanced') ?? registry.selectByTier('fast') ?? registry.selectByTier('powerful');
    const generatorEngineId = generatorProvider?.id;
    const criticEngineId = criticProvider?.id;
    const distinctEngines = !!(generatorEngineId && criticEngineId && generatorEngineId !== criticEngineId);
    if (generatorProvider && distinctEngines) {
      try {
        const creator = new AutonomousSkillCreator({
          predictionLedger,
          skillStore,
          artifactStore: skillArtifactStore,
          generator: buildLLMDraftGenerator({ provider: generatorProvider }),
          gate: buildImporterGateFn({ runGate: runOracleGate, workspace }),
          critic: buildImporterCriticFn({ critic: criticEngine }),
          generatorEngineId,
          criticEngineId,
          workspace,
          profile: 'default',
        });
        sleepCycleRunner.setAutonomousSkillCreator({
          creator,
          skillOutcomeStore,
          registry: agentRegistry,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[autonomous-creator] wiring skipped — ${msg}`);
      }
    } else if (!distinctEngines) {
      console.warn(
        '[autonomous-creator] wiring skipped — only one LLM provider tier available; A1 requires generator and critic engines to differ.',
      );
    }
  }

  // User-interest miner — live aggregation from traces + session messages.
  // Noop when traceStore is missing; session-message keywords require SessionManager.
  const userInterestMiner = traceStore
    ? new UserInterestMiner({
        traceStore,
        sessionStore: config.sessionManager?.getSessionStore(),
      })
    : undefined;

  // Phase A — specialist registry. Built-in seeds are always registered;
  // operator-supplied entries from `vinyan.json` `specialists` extend them.
  // The workflow executor uses this to format final synthesised output via
  // the matching adapter (`manual-edit-spec` is the universal default).
  // Re-read vinyan.json here to access the optional `specialists` block;
  // `loadConfig` is cheap (file read) and the result is small. Falls back
  // to built-in seeds only on any read failure.
  let specialistConfigEntries: ReadonlyArray<unknown> | undefined;
  try {
    const cfg = loadConfig(workspace);
    if (Array.isArray(cfg.specialists)) specialistConfigEntries = cfg.specialists;
  } catch {
    specialistConfigEntries = undefined;
  }
  const specialistRegistry = createSpecialistRegistry(specialistConfigEntries);

  // A5 inject-dependency registry — bus-subscribed in-memory index.
  // Built early (before the deps literal) so phase-verify can read
  // through OrchestratorDeps without a forward-reference. Built
  // unconditionally because the recorder buffer race exists
  // independent of whether a DB is wired (in-memory tests still
  // need the synchronous lookup path).
  const { createInjectDependencyRegistry } =
    require('./phases/inject-dependency-registry.ts') as typeof import('./phases/inject-dependency-registry.ts');
  const injectDependencyRegistry = createInjectDependencyRegistry(bus);

  // Adaptive parameter substrate — instantiated BEFORE `deps` so both the
  // ledger and store can be injected. The ledger persists every adaptation
  // for replay (mig 030); the store reads the latest applied value with
  // override → ledger → registry-default precedence.
  //
  // Construction is wrapped in try/catch + a single warn log so a
  // misbehaving sqlite handle does not block factory startup. On failure
  // both fields stay undefined and consumers fall back to the registry
  // default constants (A9 graceful degradation). Tests that bypass the
  // factory pass `parameterStore: new ParameterStore({...})` directly.
  let parameterLedger: import('./adaptive-params/parameter-ledger.ts').ParameterLedger | undefined;
  let parameterStore: import('./adaptive-params/parameter-store.ts').ParameterStore | undefined;
  if (db) {
    try {
      const { ParameterLedger: ParameterLedgerCtor } =
        require('./adaptive-params/parameter-ledger.ts') as typeof import('./adaptive-params/parameter-ledger.ts');
      const { ParameterStore: ParameterStoreCtor } =
        require('./adaptive-params/parameter-store.ts') as typeof import('./adaptive-params/parameter-store.ts');
      parameterLedger = new ParameterLedgerCtor(db.getDb());
      parameterStore = new ParameterStoreCtor({ ledger: parameterLedger, bus });
    } catch (err) {
      console.warn(
        `[vinyan] adaptive-params: ParameterStore construction failed — falling back to registry defaults: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      parameterLedger = undefined;
      parameterStore = undefined;
    }
  }

  // T5 — late-bind parameterStore on the SleepCycleRunner so the
  // per-task-type budget calibrator can write `thinking.budget_table`
  // entries at end-of-cycle. The runner was constructed earlier in
  // this factory (declaration order pre-dates T5); the late-bind
  // pattern avoids restructuring the entire factory.
  if (parameterStore && sleepCycleRunner) {
    sleepCycleRunner.attachParameterStore(parameterStore);
  }

  // Phase C3 — PsychosisMonitor subscribes to `trace:record` and emits
  // `psychosis:trigger` when rolling per-persona signals breach their
  // ceilings. Wired AFTER parameterStore so the monitor reads live
  // ceilings (operator tunes via the registry take effect on the next
  // trace). When parameterStore is unavailable (no DB), monitor falls
  // back to registry defaults — degraded but functional. Unsubscribe
  // handle is captured into factoryBusUnsubs so shutdown detaches.
  {
    const monitor = new PsychosisMonitor({ bus, parameterStore });
    trackBusListener(monitor.attach());
  }

  // Phase C4 — RealityAnchorReGrounder consumes `psychosis:trigger`
  // and walks the persona through the recovery state machine
  // (quarantined → rebuilding → shadow-mode → active). Subscribes to
  // `trace:record` to count clean shadow traces and trigger reentry
  // once the streak is met. Hydrates persona states from the audit
  // table on attach. When the audit store is unavailable (no DB),
  // skip wiring entirely — the C4 stack is DB-bound by design (audit
  // is the durable state).
  if (realityAnchorAuditStore) {
    realityAnchorReGrounder = new RealityAnchorReGrounder({
      bus,
      auditStore: realityAnchorAuditStore,
      parameterStore,
      // Phase C4-followup: real sub-action work bodies. citationsStore
      // backs the `rebuild` stage (drops stale citations); traceStore
      // backs the `replay` stage (counts delusion-flagged traces).
      // Both are optional — when missing, the corresponding stage
      // emits its audit row with a "skipped (no store)" reason.
      ...(personaFactCitationsStore ? { citationsStore: personaFactCitationsStore } : {}),
      ...(traceStore ? { traceStore } : {}),
    });
    trackBusListener(realityAnchorReGrounder.attach());
  }

  // GAP#1 — instantiate comprehension calibrator + LLM stage-2 engine
  // BEFORE `deps` construction so both can be injected.
  // Without these, the P2.C hybrid pipeline in core-loop is unreachable
  // (deps.llmComprehensionEngine stays undefined → stage 2 never runs).
  const comprehensionCalibrator = comprehensionStore ? new ComprehensionCalibrator(comprehensionStore) : undefined;
  // Wire comprehension substrate into SleepCycleRunner for offline mining
  // (B1 engine-fit + label-drift, B2 stage-agreement, B3 attribution).
  // Substrate is optional — if either piece is missing, the mining step
  // in the cycle silently no-ops.
  if (sleepCycleRunner && comprehensionStore && comprehensionCalibrator) {
    sleepCycleRunner.setComprehensionSubstrate(comprehensionStore, comprehensionCalibrator);
  }
  let llmComprehensionEngine: import('./comprehension/types.ts').ComprehensionEngine | undefined;
  try {
    const llmProvider =
      registry.selectByTier('balanced') ?? registry.selectByTier('fast') ?? registry.selectByTier('powerful');
    if (llmProvider && comprehensionCalibrator) {
      llmComprehensionEngine = newLlmComprehender({
        provider: llmProvider,
        calibrator: comprehensionCalibrator,
        bus,
      });
    }
  } catch {
    // Any failure leaves stage 2 unregistered; stage 1 keeps working.
  }

  const deps: OrchestratorDeps = {
    perception,
    riskRouter,
    selfModel,
    decomposer,
    workerPool,
    oracleGate,
    traceCollector,
    bus,
    workspace,
    skillManager,
    shadowRunner,
    ruleStore,
    toolExecutor,
    workerSelector,
    workerStore,
    workerLifecycle,
    fleetRegistry,
    worldGraph,
    knowledgeProviders: config.knowledgeProviders,
    knowledgeProviderOrder: config.knowledgeProviderOrder,
    criticEngine,
    testGenerator,
    // Disable exploration in test mode for deterministic routing (A3)
    explorationEpsilon: config.useSubprocess === false ? 0 : undefined,
    // Phase 5 — Instance Coordinator (PH5.8)
    instanceCoordinator: instanceCoordinator,
    // Human approval gate (A6)
    approvalGate,
    // Forward Predictor (A7: prediction error as learning signal)
    forwardPredictor,
    // Cross-task learning: eviction archiving + prior-approach loading
    rejectedApproachStore,
    // A7 learning loop — comprehension calibration persistence
    comprehensionStore,
    // P2.C stage-2 engine — hybrid pipeline only activates when present
    llmComprehensionEngine,
    // STU: historical profiler for enrichUnderstanding()
    traceStore,
    // STU Layer 2: semantic intent extraction
    understandingEngine,
    // K2.1: Provider trust for Wilson LB selection
    providerTrustStore,
    // Phase-3: per-(persona, skill, taskSig) outcome attribution
    skillOutcomeStore,
    // Phase A2.5: per-step audit log for role-protocol runs
    roleProtocolRunStore,
    // Phase C1: per-(persona, fact-target, hash) citation ledger
    personaFactCitationsStore,
    // Phase C4: re-grounding state machine — exposed for callers that
    // want to gate dispatch on persona state (e.g. capability router
    // returning `unknown` for quarantined personas).
    realityAnchorReGrounder,
    // Phase-6: runtime skill acquirer (LocalHubAcquirer / NullSkillAcquirer)
    skillAcquirer,
    // Adaptive parameter store — runtime-tunable ceilings (A10 freshness, etc.).
    // See `parameter-registry.ts` for the catalog. Falls back to defaults
    // when undefined.
    parameterStore,
    // Durable per-task event log. phase-verify uses it for cross-task
    // audit lookups (e.g. A5 inject-dependency verdict discount).
    taskEventStore,
    // In-memory inject-dependency index — read by phase-verify to
    // detect A5 dependency without paying the recorder buffer race.
    injectDependencyRegistry,
    // Economy Operating System
    costLedger,
    budgetEnforcer,
    economyRateCards: economyConfig?.rate_cards,
    costPredictor,
    dynamicBudgetAllocator,
    // HMS: Hallucination Mitigation System
    hmsConfig,
    // K2.5: MCP client pool for external tool access
    mcpClientPool,
    // Crash Recovery: task checkpoint store
    taskCheckpoint,
    // Conversation Agent Mode: session manager for cross-turn context
    sessionManager: config.sessionManager,
    // Intent Resolver: LLM registry for pre-routing semantic classification
    llmRegistry: registry,
    remediationEngine,
    // User preference learning for app/tool resolution (A7)
    userPreferenceStore,
    // User-interest miner — aggregates traces (and session messages when
    // available) so the intent resolver can reason against real past activity.
    userInterestMiner,
    // Phase A — specialist registry (downstream generators / editors).
    specialistRegistry,
    // Workflow approval gating config — passed to workflow-executor so it
    // can pause for user approval when configured.
    workflowConfig,
    // Monitoring — Self-Improving Autonomy: per-engine EMA calibration +
    // silent-regression watchdog. Phase Learn updates both on every
    // trace; dashboards subscribe to `monitoring:*` events. Drift detection
    // is stateless and is invoked inline in Phase Learn — no dep needed.
    oracleEMACalibrator,
    regressionMonitor,
    // K2.2: Engine selector for trust-weighted provider selection
    engineSelector: providerTrustStore
      ? new DefaultEngineSelector({
          trustStore: providerTrustStore,
          bus,
          marketScheduler,
          costPredictor,
          // Book-integration Wave 4.2: role-hint → tier preference.
          // The registry already stores each provider's declared tier,
          // so the selector's roleHint logic can pick Haiku/Sonnet/Opus
          // through this lookup without duplicating tier metadata.
          getProviderTier: (id: string) => {
            for (const p of registry.listProviders()) {
              if (p.id === id) return p.tier;
            }
            return undefined;
          },
          // Ecosystem O1 + O3 — when the ecosystem is enabled, the selector
          // pre-filters by runtime state and department membership.
          runtimeStateManager: ecosystemConfig?.runtime_gate_selection !== false ? ecosystemBundle?.runtime : undefined,
          departmentIndex: ecosystemBundle?.departments,
          // Ecosystem O4 — volunteer fallback invoked only when market + wilson-LB
          // fail to produce a trusted pick. Scoring context comes from the trust
          // store (trust), runtime FSM (load), and a default capability baseline.
          volunteerFallback:
            ecosystemBundle && providerTrustStore
              ? ({ taskId, departmentId }) => {
                  const bundle = ecosystemBundle!;
                  const ts = providerTrustStore!;
                  const ctx = (id: string) => {
                    const rec = ts.getProvider(id);
                    const total = (rec?.successes ?? 0) + (rec?.failures ?? 0);
                    const trust = total > 0 ? rec!.successes / total : 0.5;
                    const load = bundle.runtime.get(id)?.activeTaskCount ?? 0;
                    return { capability: 0.5, trust, currentLoad: load };
                  };
                  // Prefer the real task facts (registered by executeTask) so
                  // the volunteer fallback's commitment matches the
                  // commitment-bridge view. Fall back to a synthetic goal /
                  // deadline only when facts are absent (legacy / out-of-band
                  // entry paths).
                  const facts = taskFactsRegistry.resolve(taskId);
                  const deadlineMs = ecosystemConfig?.volunteer_fallback_deadline_ms ?? 600_000;
                  const res = bundle.coordinator.attemptVolunteerFallback({
                    taskId,
                    goal: facts?.goal ?? `fallback:${taskId}`,
                    deadlineAt: facts?.deadlineAt ?? Date.now() + deadlineMs,
                    ...(departmentId ? { departmentId } : {}),
                    contextProvider: ctx,
                  });
                  return res?.engineId ?? null;
                }
              : undefined,
        })
      : undefined,
    // Extensible Thinking — 2D routing grid compiler (Phase 2.1)
    // T3 — pass `parameterStore` so the compiler can consult the
    // `thinking.multi_hypothesis_enabled` kill-switch on every compile.
    // When the kill-switch is on AND the task lands in Profile-D, the
    // compiler emits `multi-hypothesis` config that activates the kernel
    // from PR #44. Default-false (registry default) preserves the
    // pre-T3 byte-identical behavior.
    thinkingPolicyCompiler: extensibleThinkingEnabled
      ? new DefaultThinkingPolicyCompiler({ ...extensibleThinkingConfig, parameterStore })
      : undefined,
    // Wave 1: Goal-Satisfaction Outer Loop — evaluator is instantiated only
    // when goalLoop is enabled in config; the wrapper in executeTask uses
    // this as the on/off signal (presence implies active).
    goalEvaluator: goalLoopConfig?.enabled ? new DefaultGoalEvaluator() : undefined,
    goalLoop: goalLoopConfig,
    // Wave 3: Agent-Facing Memory API ("second brain") — read-only queries
    // over WorldGraph / Trace / Skill / Rule / RejectedApproach stores with
    // per-task LRU caching. Additive; on by default.
    agentMemory: agentMemoryEnabled
      ? new AgentMemoryAPIImpl({
          worldGraph,
          skillStore,
          skillManager,
          traceStore,
          ruleStore,
          rejectedApproachStore,
          selfModel,
        })
      : undefined,
    // C1: opt-in flag — when true and `agentMemory` is wired, the critic
    // call site hydrates `CriticContext` with prior failures + base-rate.
    criticHistoricalAdversaryEnabled,
    skillHintsConfig,
    goalGroundingPolicy,
    // Ecosystem: dispatch-scoped task facts so CommitmentBridge can resolve
    // goal/targetFiles/deadlineAt synchronously when an auction completes.
    taskFactsRegistry,
    // Wave 2: Replan Engine — only active when both goalLoop and replan are
    // enabled. Self-assembles L1 perception so outer-loop doesn't need routing.
    replanEngine:
      goalLoopConfig?.enabled && replanConfig?.enabled
        ? new DefaultReplanEngine(
            { decomposer, perception, bus, failurePatternLibrary: buildFailurePatternLibrary() },
            replanConfig,
          )
        : undefined,
    replanConfig,
    // Wave 6: Workflow registry — always instantiated with the 4 built-in
    // strategies. Additive and metadata-only; the core-loop uses it as a
    // strategy validator (unknown → fallback) without changing dispatch.
    workflowRegistry: new WorkflowRegistry(),
    // Agent Context Layer: post-task learning for persistent identity/memory/skills
    agentContextUpdater,
    // AgentProfile — workspace-level Vinyan Agent identity (singleton)
    agentProfile,
    agentProfileStore,
    // Specialist agent registry — ts-coder, writer, secretary, etc.
    agentRegistry,
    // Multi-agent: SOUL.md store — used by conversational short-circuit
    // to inject the same evolved persona that worker-pool injects in
    // full-pipeline. Optional; falls back to inline `agent.soul` when absent.
    soulStore,
    // Phase 2: rule-first specialist router (skips LLM when rule-match fires)
    agentRouter,
    // Phase 2: gate for token-level `agent:text_delta` emission in the
    // conversational short-circuit path of the core loop.
    streamingAssistantDelta,
    // Hybrid skills — make the simple registry visible to the conversational
    // short-circuit path so `/skill-name` invocations and description matches
    // surface bodies in conversational replies + delegated sub-tasks. Worker-
    // pool already has this via `setSimpleSkillRegistry`; this dep covers the
    // hand-built-prompt path that doesn't go through worker-pool.
    simpleSkillRegistry,
    simpleSkillMatcherOpts:
      skillsCfg?.simple?.match_threshold !== undefined || skillsCfg?.simple?.match_top_k !== undefined
        ? {
            ...(skillsCfg?.simple?.match_threshold !== undefined
              ? { threshold: skillsCfg.simple.match_threshold }
              : {}),
            ...(skillsCfg?.simple?.match_top_k !== undefined ? { topK: skillsCfg.simple.match_top_k } : {}),
          }
        : undefined,
    // External Coding CLI strategy — wired so the deterministic intent
    // pre-classifier can dispatch through it. When undefined (require
    // failure / store missing), the dispatch surfaces an honest
    // unsupported-capability outcome rather than reverting to shell_exec.
    codingCliStrategy,
  };

  // K2.3: Wire concurrent dispatcher (needs executeTask thunk, so done after deps)
  const k2TaskQueue = createTaskQueue({ maxConcurrent: 5 });
  const executeTaskThunk = (subInput: TaskInput) => executeTask(subInput, deps);
  deps.concurrentDispatcher = new DefaultConcurrentDispatcher({
    taskQueue: k2TaskQueue,
    executeTask: executeTaskThunk,
    bus,
  });

  // ACR: Wire RoomDispatcher. The `resolveParticipant` callback queries the
  // local workerStore for distinct-model candidates; when the fleet has fewer
  // than 2 distinct modelIds active, it returns null, phase-generate catches
  // RoomAdmissionFailure, and the dispatch falls through to the existing
  // agentic-loop branch — a safe, additive degrade path.
  const roomStore = db ? new RoomStore(db.getDb()) : undefined;
  deps.roomDispatcher = new RoomDispatcher({
    runAgentLoop,
    resolveParticipant: async ({ usedModelIds }) => {
      if (!workerStore) return null;
      const candidates = workerStore.findActive();
      const available = candidates.find((w) => !usedModelIds.has(w.config.modelId));
      if (!available) return null;
      return { workerId: available.id, workerModelId: available.config.modelId };
    },
    workspace,
    bus,
    goalVerifier: goalAlignmentVerify,
    roomStore,
    // Ecosystem O3 — rooms with `contract.teamId` round-trip their shared
    // keys through the team's persistent blackboard. Enabled automatically
    // when the ecosystem is wired; rooms without a teamId are unaffected.
    ...(ecosystemBundle ? { teamManager: ecosystemBundle.teams } : {}),
  });

  // Wave A: Error Attribution Bus — consumes orphaned learning signals and
  // routes them into corrective actions. Subscribes to selfmodel:systematic_miscalibration,
  // prediction:miscalibrated, and hms:risk_scored bus events. A3: all logic is
  // threshold comparisons + method dispatch.
  {
    const errorAttribution = new ErrorAttributionBus({
      bus,
      onSelfModelReset: (taskSig, forceMinLevel) => {
        console.log(`[vinyan] ErrorAttribution: SelfModel reset for '${taskSig}', forceMinLevel=${forceMinLevel}`);
      },
      onPredictionRecalibrate: (taskId, brierScore) => {
        console.log(`[vinyan] ErrorAttribution: prediction recalibrate for ${taskId}, brier=${brierScore.toFixed(3)}`);
      },
      onHMSFailureInject: (taskId, riskScore, signal) => {
        console.log(
          `[vinyan] ErrorAttribution: HMS failure inject for ${taskId}, risk=${riskScore.toFixed(2)}, signal=${signal}`,
        );
      },
    });
    errorAttribution.start();
    deps.errorAttributionBus = errorAttribution;
  }

  // Wave B: Decomposition Learner — records winning DAG shapes after successful
  // outer-loop iterations for future seed retrieval. Gated on patternStore.
  if (patternStore) {
    deps.decompositionLearner = new DecompositionLearner({ patternStore });
  }

  // Wave 5a: Reactive micro-learning — close the failure-cluster → rule loop.
  // Subscribes to `task:complete` (feeds detector) and `failure:cluster-detected`
  // (synthesizes + persists probational rule). Gated OFF by default; when
  // disabled, NO listeners are attached so there's zero runtime cost.
  if (reactiveLearningConfig?.enabled && ruleStore && traceStore) {
    const detector = new FailureClusterDetector(reactiveLearningConfig, bus);
    const reactiveRuleStore = ruleStore;
    const reactiveTraceStore = traceStore;

    trackBusListener(
      bus.on('task:complete', ({ result }) => {
        // `input-required` is a pause for clarification, not a terminal failure.
        if (result.status === 'input-required') return;
        const sig = result.trace?.taskTypeSignature;
        if (!sig) return;
        detector.observe({
          taskSignature: sig,
          outcome: result.status === 'completed' ? 'success' : 'failure',
          timestamp: Date.now(),
          taskId: result.id,
        });
      }),
    );

    trackBusListener(
      bus.on('failure:cluster-detected', (payload) => {
        try {
          const traces = reactiveTraceStore.findByTaskType(payload.taskSignature, 20);
          const summaries = traces.map(traceToReactiveSummary).filter((s): s is ReactiveTraceSummary => s !== null);
          if (summaries.length < 2) {
            bus.emit('reactive:rule-skipped', {
              taskSignature: payload.taskSignature,
              reason: 'insufficient-failure-summaries',
            });
            return;
          }
          const cluster: FailureCluster = {
            taskSignature: payload.taskSignature,
            failureCount: payload.failureCount,
            taskIds: payload.taskIds,
            windowStart: 0,
            windowEnd: Date.now(),
          };
          const proposed = synthesizeReactiveRule(cluster, summaries);
          if (!proposed) {
            bus.emit('reactive:rule-skipped', {
              taskSignature: payload.taskSignature,
              reason: 'no-actionable-pattern',
            });
            return;
          }
          const evolutionary = reactiveRuleToEvolutionary(proposed);
          reactiveRuleStore.insert(evolutionary);
          bus.emit('reactive:rule-generated', {
            ruleId: evolutionary.id,
            taskSignature: payload.taskSignature,
            action: evolutionary.action,
            specificity: evolutionary.specificity,
          });
        } catch (err) {
          bus.emit('reactive:rule-skipped', {
            taskSignature: payload.taskSignature,
            reason: `error:${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }),
    );
  }

  // Phase 6.4: Late-bind delegation deps to worker pool
  const delegationRouter = new DelegationRouter();

  // Agent Conversation — consult_peer (PR #7): build a deterministic
  // peer consultant backed by the LLM provider registry. The consultant
  // picks the first reasoning engine whose `id` differs from the
  // worker's current `routing.model`, preferring higher tiers first.
  // This honors A1 epistemic separation (generator != verifier) at the
  // cross-model level without introducing a new dependency abstraction.
  //
  // Returns `null` when no distinct peer is available (e.g., only one
  // provider is registered). handleConsultPeer in agent-loop treats
  // null as a denial rather than consulting the same model.
  const PEER_SYSTEM_PROMPT = [
    'You are a structured second-opinion assistant in the Vinyan orchestrator.',
    'A peer agent has asked you a specific question — answer it directly and concisely.',
    'Your response will be treated as ADVISORY (heuristic tier) by the asking agent,',
    'who has their own evidence base and the full task context.',
    '',
    'Rules:',
    '- Give a direct answer first, then brief supporting reasoning (2-4 sentences total).',
    '- If you disagree with an implied approach, say so and explain why.',
    '- If you do not have enough context to answer, say "insufficient context" and list what you would need.',
    '- Do not speculate beyond the scope of the question.',
    '- Do not ask follow-up questions — you are not in the conversation loop.',
  ].join('\n');
  const peerConsultant: NonNullable<AgentLoopDeps['peerConsultant']> = async (request, workerModelId) => {
    // Preferred tier order: powerful → balanced → fast. Within each
    // tier we only accept a provider whose id differs from the worker's.
    const tiers = ['powerful', 'balanced', 'fast'] as const;
    let peer: ReturnType<typeof registry.selectByTier> | undefined;
    for (const tier of tiers) {
      const candidate = registry.selectByTier(tier);
      if (candidate && candidate.id !== workerModelId) {
        peer = candidate;
        break;
      }
    }
    if (!peer) return null;

    const start = performance.now();
    const userPrompt = request.context
      ? `Question: ${request.question}\n\nContext: ${request.context}`
      : `Question: ${request.question}`;
    // Cap the peer response budget aggressively — consultations are
    // lightweight by design. Clients can hint via requestedTokens but
    // the server-side cap is authoritative.
    const maxTokens = Math.min(Math.max(request.requestedTokens ?? 1500, 256), 2000);
    const response = await peer.generate({
      systemPrompt: PEER_SYSTEM_PROMPT,
      userPrompt,
      maxTokens,
    });
    return {
      opinion: response.content,
      // A5: hardcoded heuristic-tier cap. The peer LLM cannot self-promote
      // to 'known' tier regardless of what it writes in its response.
      confidence: 0.7,
      confidenceSource: 'llm-self-report',
      peerEngineId: peer.id,
      tokensUsed: {
        input: response.tokensUsed.input,
        output: response.tokensUsed.output,
      },
      durationMs: Math.round(performance.now() - start),
    };
  };

  const agentLoopDeps: Partial<AgentLoopDeps> = {
    workspace,
    contextWindow: 128_000,
    agentWorkerEntryPath: resolve(import.meta.dir, 'agent/agent-worker-entry.ts'),
    proxySocketPath: llmProxy?.socketPath,
    toolExecutor: {
      execute: async (call, context) => {
        const results = await toolExecutor.executeProposedTools([call], context);
        return results[0]!;
      },
    },
    compressPerception,
    bus,
    delegationRouter,
    executeTask: executeTaskThunk,
    peerConsultant,
    // Phase 7e: surface dynamically discovered MCP tools in the agent
    // manifest. The map is shared by reference with `toolExecutor`, so
    // tools registered after orchestrator startup appear automatically.
    extraTools: mcpToolMap,
    // Agent Conversation §5.6: hand the InstanceCoordinator (already
    // built above for phase-predict's worker-saturation fallback) to
    // the agent loop too, so subagent-style `delegate_task` calls can
    // also dispatch to remote peers. When `instanceCoordinator` is
    // undefined this property simply doesn't exist on deps and the
    // loop falls back to local-only dispatch.
    instanceCoordinator,
    // Book-integration Wave 1.1: worker-level silence watchdog. Enabled
    // by default with conservative thresholds — 15 s to warn, 45 s to
    // flag stalled. A worker legitimately thinking through a hard
    // problem typically emits progress events (`agent:tool_executed`,
    // `agent:turn_complete`) within the warn window; crossing 45 s
    // without any turn at all is a strong indicator the subprocess is
    // stuck (infinite loop, blocking read, dead LLM call). Operators
    // can override via config.silentAgentConfig or disable entirely
    // by passing `{ warnAfterMs: Number.MAX_SAFE_INTEGER - 1, ... }`.
    silentAgentConfig: config.silentAgentConfig ?? {
      warnAfterMs: 15_000,
      stallAfterMs: 45_000,
    },
    // Wave 5b: surface skill hints in the worker's init turn constraints.
    // Best-effort read of `deps.agentMemory` — when agentMemory is undefined
    // (config opt-out), the agent loop's guard short-circuits the query.
    agentMemory: deps.agentMemory,
    skillHintsConfig,
    // Wave 4: goal-check hook in agent-loop done path. Reuses Wave 1's
    // evaluator so both levels agree on scoring semantics. Gated off by
    // default via agentLoopGoalTermination config.
    goalEvaluator: deps.goalEvaluator,
    goalTerminationConfig: agentLoopGoalTerminationConfig,
    // Phase 2 realtime streaming (gated by vinyan.json → streaming.assistantDelta).
    streamingAssistantDelta,
    // Multi-agent: specialist registry + SOUL + episodic context all flow
    // through the init turn so subprocess workers see the same persona that
    // the in-process path injects. Absent registries => legacy behaviour.
    ...(agentRegistry ? { agentRegistry } : {}),
    ...(soulStore ? { soulStore } : {}),
    ...(agentContextBuilder ? { agentContextBuilder } : {}),
  };
  workerPool.setAgentLoopDeps(agentLoopDeps as AgentLoopDeps);

  // Wire bus listeners (read-only observers — A3 compliance)
  const metricsCollector = new MetricsCollector();
  const detachMetrics = metricsCollector.attach(bus);
  const degradationBridgeHandle = attachDegradationEventBridge(bus);
  const degradationStatus = degradationStatusEnabled
    ? new DegradationStatusTracker({
        ...(degradationStatusTtlMs !== undefined ? { entryTtlMs: degradationStatusTtlMs } : {}),
      })
    : undefined;
  const detachDegradationStatus = degradationStatus?.attach(bus);
  const traceListenerHandle = attachTraceListener(bus, { workerStore });
  // P3.B — records adaptive-behavior comprehension events
  // (calibrated, calibration_diverged, ceiling_adjusted) + AXM#7 Brier
  // miscalibration emission. Uses the calibrator wired above.
  const comprehensionTraceHandle = attachComprehensionTraceListener({
    bus,
    traceCollector,
    calibrator: comprehensionCalibrator,
  });

  const detachAudit = attachAuditListener(bus, join(workspace, '.vinyan', 'audit.jsonl'));
  const detachAccuracy = oracleAccuracyStore ? attachOracleAccuracyListener(bus, oracleAccuracyStore) : undefined;
  // Persist curated bus events per task for historical UI process replay.
  const taskEventRecorderHandle = taskEventStore ? attachTaskEventRecorder(bus, taskEventStore) : undefined;

  // GAP-H failure mode detection (G5: was dead code, now live)
  const gapHDetector = new GapHDetector(bus);
  const detachGapH = gapHDetector.attach();

  // A7: Cache predictions for shadow feedback loop (prediction is not persisted to DB)
  const predictionCache = new Map<string, import('./types.ts').SelfModelPrediction>();
  trackBusListener(
    bus.on('selfmodel:predict', ({ prediction }: { prediction: import('./types.ts').SelfModelPrediction }) => {
      predictionCache.set(prediction.taskId, prediction);
      // Keep cache bounded
      if (predictionCache.size > 200) {
        const oldest = predictionCache.keys().next().value;
        if (oldest) predictionCache.delete(oldest);
      }
    }),
  );

  // Shadow validation listener — update trace store and feed back to Self-Model (H3 + A7)
  if (shadowRunner && traceStore) {
    trackBusListener(
      bus.on('shadow:complete', ({ result }) => {
        traceStore.updateShadowValidation(result.taskId, result);
        // A7: Feed shadow outcome back to Self-Model for calibration
        const cached = predictionCache.get(result.taskId);
        if (cached && 'calibrate' in selfModel) {
          try {
            const shadowTrace = {
              taskId: result.taskId,
              outcome: result.testsPassed ? ('success' as const) : ('failure' as const),
              durationMs: result.durationMs,
              qualityScore: { composite: result.testsPassed ? 0.8 : 0.3 },
            } as import('./types.ts').ExecutionTrace;
            selfModel.calibrate(cached, shadowTrace);
          } catch {
            /* best-effort calibration */
          }
        }
        predictionCache.delete(result.taskId);
      }),
    );
  }

  // Session counter — triggers sleep cycle at interval (H1)
  let sessionCount = 0;

  // Shadow background loop — safety net for missed fire-and-forget calls (P3.2)
  const SHADOW_POLL_ACTIVE_INTERVAL_MS = 10_000;
  const SHADOW_POLL_MAX_IDLE_INTERVAL_MS = 60_000;
  let shadowTimer: ReturnType<typeof setTimeout> | undefined;
  let shadowIdlePolls = 0;
  let shadowPollRunning = false;
  let shadowPollRequested = false;
  let shadowPollStopped = false;
  if (shadowRunner) {
    const scheduleShadowPoll = (delayMs: number) => {
      if (shadowPollStopped) return;
      if (shadowTimer) clearTimeout(shadowTimer);
      shadowTimer = setTimeout(runShadowPoll, delayMs);
      (shadowTimer as { unref?: () => void }).unref?.();
    };
    const nextShadowDelay = (processedJob: boolean) => {
      if (processedJob || shadowPollRequested) return 0;
      return Math.min(
        SHADOW_POLL_ACTIVE_INTERVAL_MS * 2 ** Math.max(0, shadowIdlePolls - 1),
        SHADOW_POLL_MAX_IDLE_INTERVAL_MS,
      );
    };
    const runShadowPoll = async () => {
      if (shadowPollStopped) return;
      if (shadowPollRunning) {
        shadowPollRequested = true;
        return;
      }
      shadowPollRunning = true;
      shadowPollRequested = false;
      let processedJob = false;
      try {
        const result = await shadowRunner.processNext();
        if (result) {
          processedJob = true;
          shadowIdlePolls = 0;
          bus.emit('shadow:complete', {
            job: {
              id: '',
              taskId: result.taskId,
              status: 'done' as const,
              enqueuedAt: 0,
              retryCount: 0,
              maxRetries: 1,
            },
            result,
          });
        } else {
          shadowIdlePolls = Math.min(shadowIdlePolls + 1, 16);
        }
      } catch {
        shadowIdlePolls = Math.min(shadowIdlePolls + 1, 16);
        /* best-effort background processing */
      } finally {
        shadowPollRunning = false;
        scheduleShadowPoll(nextShadowDelay(processedJob));
      }
    };
    trackBusListener(
      bus.on('shadow:enqueue', () => {
        shadowIdlePolls = 0;
        shadowPollRequested = true;
        scheduleShadowPoll(0);
      }),
    );
    scheduleShadowPoll(SHADOW_POLL_ACTIVE_INTERVAL_MS);
  }

  // Phase-11: SkillUsageTracker — accumulates `skill:viewed` signals per
  // taskId so the executeTask wrapper can compare loaded vs viewed skill
  // sets and emit `bid:overclaim_detected` when the persona used too few
  // of the skills it declared. Pure in-memory; cleared per-task after
  // evaluation. A9-compliant: subscription/handler are best-effort.
  const skillUsageTracker = new SkillUsageTracker();
  trackBusListener(
    bus.on('skill:viewed', ({ taskId, skillId }: { taskId: string; skillId: string }) => {
      try {
        skillUsageTracker.recordView(taskId, skillId);
      } catch {
        /* tracker is observational; never propagate */
      }
    }),
  );

  // Phase-12: route `bid:overclaim_detected` events to the persona-keyed
  // overclaim ledger on the live MarketScheduler. The ledger surfaces a
  // multiplicative penalty into `scoreBid` on the persona's next bid,
  // closing the producer/consumer loop. Best-effort — never propagate.
  if (marketScheduler) {
    const tracker = marketScheduler.getPersonaOverclaimTracker();
    trackBusListener(
      bus.on('bid:overclaim_detected', ({ agentId }: { agentId: string }) => {
        try {
          tracker.recordOverclaim(agentId);
        } catch {
          /* observational */
        }
      }),
    );
  }

  // Hybrid skill redesign — track simple-skill invocations per task. The
  // worker-pool emits `skill:simple_invoked` for every body inlined into a
  // task's prompt; we accumulate names in a per-task set so the executeTask
  // wrapper can record outcomes at task completion. Pure in-memory; cleared
  // after the outcome record is written.
  const simpleSkillInvocations = new Map<string, Set<string>>();
  trackBusListener(
    bus.on('skill:simple_invoked', ({ taskId, skillName }: { taskId: string; skillName: string }) => {
      try {
        let set = simpleSkillInvocations.get(taskId);
        if (!set) {
          set = new Set<string>();
          simpleSkillInvocations.set(taskId, set);
        }
        set.add(skillName);
      } catch {
        /* observational */
      }
    }),
  );

  const orchestrator: Orchestrator = {
    executeTask: async (input: TaskInput) => {
      const result = await executeTask(input, deps);
      sessionCount++;

      // Phase-15 (M2 closure): capture the per-task viewed-skill set once.
      // Used by BOTH the outcome recorder (for filtered attribution — only
      // viewed-and-loaded skills get credit) AND the overclaim comparator
      // (Phase-11). Hoisting the read here keeps a single source of truth
      // for the task's view signal and preserves the existing clearTask
      // ordering (still runs in the overclaim block's finally).
      const viewedSkillIds = skillUsageTracker.getViewed(input.id);

      // Phase-5A: record per-(persona, skill, taskSig) outcomes for the
      // SkillOutcomeStore. Single integration point — wraps every task that
      // flows through the orchestrator's public surface, so the recorder
      // doesn't need to be threaded through every `task:complete` emit site
      // in core-loop. Best-effort: failures are swallowed so a recorder bug
      // never breaks task completion.
      //
      // Phase-15: pass the viewed set so attribution credits only the skills
      // the LLM actually fetched via `skill_view`. Empty set → legacy
      // equal-credit fallback (see WHY in `recordSkillOutcomesFromBid`).
      if (deps.skillOutcomeStore && deps.agentRegistry) {
        try {
          const { recordTaskOutcomeForPersona } = await import('./agents/task-outcome-recorder.ts');
          recordTaskOutcomeForPersona(input, result, deps.agentRegistry, deps.skillOutcomeStore, viewedSkillIds);
        } catch {
          /* outcome recording is observational; never fail the task on it */
        }
      }

      // Hybrid skill redesign — record outcomes for any simple-layer skill
      // body that was inlined for this task. Feeds `SkillOutcomeStore` so the
      // bridge (Phase 5) can promote skills with sufficient evidence.
      if (deps.skillOutcomeStore) {
        const invoked = simpleSkillInvocations.get(input.id);
        if (invoked && invoked.size > 0) {
          try {
            const { recordSimpleSkillOutcomes } = await import('./agents/task-outcome-recorder.ts');
            recordSimpleSkillOutcomes(input, result, invoked, deps.skillOutcomeStore);
          } catch {
            /* outcome recording is observational; never fail the task on it */
          }
        }
        simpleSkillInvocations.delete(input.id);
      }

      // Phase-11: overclaim comparator (M1). Compares the persona's
      // declared loadout (from agentRegistry) against the skills the LLM
      // actually viewed during execution (from skillUsageTracker). When
      // ratio < threshold and ≥2 skills were declared, emit
      // `bid:overclaim_detected`. Always clears the per-task tracker
      // entry to keep memory bounded across long-running orchestrators.
      //
      // Phase-12: when the evaluation actually ran (≥2 declared skills),
      // also record an observation on the live MarketScheduler's persona
      // overclaim tracker — observations are the denominator of the bid
      // penalty so they MUST increment for every eligible task, not just
      // flagged ones. Without this, a persona with one overclaim and one
      // clean run would be punished as if it had 100% overclaim.
      if (deps.agentRegistry && input.agentId) {
        try {
          const derived = deps.agentRegistry.getDerivedCapabilities(input.agentId);
          if (derived) {
            const loadedSkillIds = derived.loadedSkills.map((s) => s.frontmatter.id);
            const evaluation = evaluateOverclaim(loadedSkillIds, viewedSkillIds);
            if (evaluation.reason === 'evaluated' && marketScheduler) {
              try {
                marketScheduler.getPersonaOverclaimTracker().recordObservation(input.agentId);
              } catch {
                /* tracker is observational */
              }
            }
            if (evaluation.flagged) {
              bus.emit('bid:overclaim_detected', {
                taskId: input.id,
                agentId: input.agentId,
                declaredCount: evaluation.declaredCount,
                viewedCount: evaluation.viewedCount,
                viewedRatio: evaluation.viewedRatio,
              });
            }
          }
        } catch {
          /* overclaim evaluation is observational; never fail the task on it */
        } finally {
          skillUsageTracker.clearTask(input.id);
        }
      }

      // Trigger sleep cycle at interval (best-effort, never blocks main flow)
      if (sleepCycleRunner && sessionCount >= sleepCycleRunner.getInterval()) {
        sleepCycleRunner.run().catch((err) => {
          // Best-effort for the task, but never silent: a swallowed error here stops all learning.
          console.warn(`[vinyan] Sleep cycle failed: ${err instanceof Error ? err.message : String(err)}`);
        });
        sessionCount = 0;
      }

      return result;
    },
    executeTaskBatch: async (tasks: TaskInput[]) => {
      const { executeTaskBatch } = await import('./core-loop.ts');
      return executeTaskBatch(tasks, deps);
    },
    traceCollector,
    traceListener: traceListenerHandle,
    bus,
    sessionManager: config.sessionManager,
    shadowRunner,
    skillManager,
    sleepCycleRunner,
    workerLifecycle,
    localOracleProfileStore,
    localOracleLifecycle,
    fleetRegistry,
    // Exposed stores for API server wiring (G7)
    traceStore,
    taskEventStore,
    ruleStore,
    skillStore,
    // Hybrid skills — surface the simple registry + heavy artifact store on
    // the factory's return so the API server can build the unified Skill
    // Library catalog without re-instantiating either subsystem.
    simpleSkillRegistry,
    skillArtifactStore,
    patternStore,
    shadowStore,
    workerStore,
    engineRegistry,
    llmRegistry: registry,
    agentProfileStore,
    agentProfile,
    agentContextStore,
    agentProposalStore,
    agentRegistry,
    mcpClientPool,
    oracleAccuracyStore,
    predictionLedger,
    providerTrustStore,
    federationBudgetPool,
    marketScheduler,
    capabilityModel,
    worldGraph,
    metricsCollector,
    degradationStatus,
    approvalGate,
    approvalLedgerStore,
    costLedger,
    budgetEnforcer,
    costPredictor,
    dynamicBudgetAllocator,
    // External Coding CLI surface — exposed for the API server (mounts
    // /api/v1/coding-cli/*) and for tests to drive directly without
    // bouncing through the orchestrator's executeTask path.
    codingCliController,
    codingCliStrategy,
    codingCliStore: codingCliStoreInstance,
    // Durable agent cron — table is shipped in mig 006; the store is
    // a thin wrapper. Construct unconditionally when a DB is available.
    gatewayScheduleStore: db
      ? (() => {
          // Lazy import to keep the gateway/scheduling module out of
          // load paths that don't touch the API server (e.g. CLI run).
          const { GatewayScheduleStore: GatewaySchedStoreCtor } =
            require('../db/gateway-schedule-store.ts') as typeof import('../db/gateway-schedule-store.ts');
          return new GatewaySchedStoreCtor(db.getDb());
        })()
      : undefined,
    skillProposalStore: db
      ? (() => {
          const { SkillProposalStore: SkillProposalStoreCtor } =
            require('../db/skill-proposal-store.ts') as typeof import('../db/skill-proposal-store.ts');
          return new SkillProposalStoreCtor(db.getDb());
        })()
      : undefined,
    skillAutogenStateStore: db
      ? (() => {
          const { SkillAutogenStateStore: AutogenStoreCtor } =
            require('../skills/autogen-state-store.ts') as typeof import('../skills/autogen-state-store.ts');
          return new AutogenStoreCtor(db.getDb());
        })()
      : undefined,
    parameterLedger,
    parameterStore,
    // W2: optional plugin subsystem — populated when
    // `config.plugins.enabled` is true. pluginRegistry / messagingLifecycle
    // / pluginWarnings are filled in asynchronously by the init promise,
    // so consumers must `await pluginsReady` before reading them. Getters
    // read the closure variables to surface the latest state without the
    // factory needing to rebuild its return object.
    ...(pluginsReady ? { pluginsReady } : {}),
    getSessionCount: () => sessionCount,
    close: async () => {
      // Order matters:
      //   1. Stop event sources (interval, bus listeners) so new work
      //      cannot arrive while we tear down stores.
      //   2. Kill subprocesses (warm workers, MCP) to release their
      //      stdin/stdout fds before anything that depends on stable
      //      file descriptors.
      //   3. Await file-watcher close (chokidar holds fs.watch fds)
      //      BEFORE db.close() — otherwise chokidar can fire events
      //      into a closed DB and the chokidar worker thread may
      //      briefly outlive us.
      //   4. Close LLM proxy, world graph, DB — in increasing order
      //      of "holds file locks for long time".
      shadowPollStopped = true;
      if (shadowTimer) clearTimeout(shadowTimer);
      detachGapH();
      detachMetrics();
      degradationBridgeHandle.detach();
      detachDegradationStatus?.();
      traceListenerHandle.detach();
      comprehensionTraceHandle.detach();
      detachAudit();
      detachAccuracy?.();
      try {
        injectDependencyRegistry.detach();
      } catch {
        /* best-effort */
      }
      taskEventRecorderHandle?.detach();
      for (const unsub of factoryBusUnsubs.splice(0)) {
        try {
          unsub();
        } catch {
          /* best-effort */
        }
      }
      approvalGate.clear();

      // External Coding CLI — cancel any live sessions before tearing
      // down workers. Sessions own subprocesses + chokidar watchers;
      // letting them outlive the orchestrator leaks fds and stdout
      // pipes that hold the loop alive.
      if (codingCliController) {
        try {
          await raceTimeout(codingCliController.dispose(), 5_000);
        } catch {
          /* best-effort */
        }
      }

      // Kill warm worker subprocesses FIRST — without this, their stdin
      // pipes hold file descriptors that keep the parent event loop
      // alive past shutdown, and the subprocesses themselves can
      // outlive the parent in some shells.
      try {
        workerPool.shutdown();
      } catch {
        /* best-effort */
      }
      // W3 H3 cron — stop ScheduleRunner BEFORE the lifecycle so a tick
      // that's already in flight gets the lifecycle it was built with.
      if (scheduleRunnerHandle) {
        try {
          scheduleRunnerHandle.stop();
        } catch {
          /* best-effort */
        }
      }
      // W2 messaging adapters — stop before we tear down anything the
      // adapter callbacks might reach (bus is still alive at this point,
      // but adapters may own their own fds/sockets).
      if (messagingLifecycle) {
        try {
          await raceTimeout(
            messagingLifecycle.stopAll().then(() => undefined),
            2_000,
          );
        } catch {
          /* best-effort */
        }
      }
      // Gateway dispatcher — unsubscribe from the bus. `stopAll` already
      // stopped adapter polling; the dispatcher's own bus handler still
      // needs explicit teardown so a late `bus.emit` doesn't fire through
      // a half-torn-down dispatcher.
      if (pluginsReady) {
        try {
          const bounded = Promise.race<PluginInitResult | undefined>([
            pluginsReady,
            new Promise<undefined>((resolve) => {
              const t = setTimeout(() => resolve(undefined), 1_000);
              (t as { unref?: () => void }).unref?.();
            }),
          ]).catch(() => undefined);
          const initResult = await bounded;
          initResult?.dispatcher?.stop();
        } catch {
          /* best-effort */
        }
      }
      // MCP client pool — subprocess-based. shutdown() is async but we
      // bound the wait so a misbehaving MCP server cannot strand us.
      if (mcpClientPool) {
        try {
          await raceTimeout(mcpClientPool.shutdown(), 2_000);
        } catch {
          /* best-effort */
        }
      }
      // Chokidar file watcher — releases fs.watch fds. Await so these
      // fds are closed before the event loop tries to exit.
      if (fileWatcher) {
        try {
          await raceTimeout(fileWatcher.stop(), 1_000);
        } catch {
          /* best-effort */
        }
      }
      try {
        llmProxy?.close();
      } catch {
        /* best-effort */
      }
      try {
        worldGraph?.close();
      } catch {
        /* best-effort */
      }
      // Only close the db if we opened it. Injected handles belong to the caller
      // and may still be in use (e.g. serve.ts's sessionManager needs it for
      // suspendAll() after orchestrator.close()).
      if (ownsDb) {
        try {
          db?.close();
        } catch {
          /* best-effort */
        }
      }
    },
  };

  // W2 plugin subsystem — expose pluginRegistry / messagingLifecycle /
  // pluginWarnings as live getters so consumers see the latest state once
  // the async `pluginsReady` resolves. Defined here (after the object is
  // built) to avoid spread-losing-getter semantics. When the flag is off,
  // `pluginsReady` is undefined and these getters are not installed — the
  // orchestrator shape stays byte-for-byte identical to the pre-wiring
  // version.
  if (pluginsReady) {
    Object.defineProperty(orchestrator, 'pluginRegistry', {
      enumerable: true,
      configurable: true,
      get: () => pluginRegistry,
    });
    Object.defineProperty(orchestrator, 'messagingLifecycle', {
      enumerable: true,
      configurable: true,
      get: () => messagingLifecycle,
    });
    Object.defineProperty(orchestrator, 'pluginWarnings', {
      enumerable: true,
      configurable: true,
      get: () => pluginWarnings,
    });
  }

  // W2 task #18: fulfill the deferred `executeTask` closure the gateway
  // dispatcher holds. This MUST happen before `startAll()` — the dispatcher
  // bus subscription is live the moment the adapter publishes its first
  // envelope. We bounce through `orchestrator.executeTask` at call time
  // rather than capturing a bound reference so tests can override
  // `orchestrator.executeTask` post-construction (the default wrapper
  // invokes core-loop's `executeTask` plus sleep-cycle tracking).
  orchestratorExecuteTask = (input: TaskInput) => orchestrator.executeTask(input);

  // W2 task #18: kick off messaging-adapter startup once plugins finish
  // initialising. Adapters poll asynchronously; the factory returns
  // promptly so synchronous consumers aren't blocked. Start failures are
  // logged but never fatal — the orchestrator stays bootable even if
  // Telegram's auth fails.
  if (pluginsReady) {
    void pluginsReady
      .then(async (result) => {
        if (result.lifecycle) {
          const startReport = await result.lifecycle.startAll();
          for (const failure of startReport.failed) {
            console.warn('[gateway] adapter failed to start', failure);
          }
        }
        // Dispatcher.start() is already invoked inside initializePlugins;
        // no additional wiring needed here.

        // W3 H3: construct + start the NL-cron runner. Needs the same
        // `deferredExecuteTask` closure the dispatcher holds, plus the
        // messaging lifecycle for reply routing and the market scheduler
        // for a single-tick-source clock (A3). Adapter-less (CLI-only)
        // deployments still get cron: origin=cli schedules just log.
        if (db) {
          try {
            scheduleRunnerHandle = setupScheduleRunner({
              db: db.getDb(),
              executeTask: deferredExecuteTask,
              lifecycle: result.lifecycle,
              marketScheduler,
              log: (level, msg, meta) => {
                if (level === 'error') console.error(`[gateway-cron] ${msg}`, meta ?? '');
                else if (level === 'warn') console.warn(`[gateway-cron] ${msg}`, meta ?? '');
                else console.log(`[gateway-cron] ${msg}`, meta ?? '');
              },
            });
            scheduleRunnerHandle.start();
          } catch (err) {
            console.warn('[gateway-cron] setup failed', err);
          }
        }
      })
      .catch((err) => {
        console.error('[gateway] startup failed', err);
      });
  }

  // W3 P3: wire the USER.md dialectic observer into SessionManager if one
  // is injected. Every user turn gets compared to each section's
  // predicted_response; deltas ledger into `user_md_prediction_errors` and
  // the Sleep Cycle (P5) or a manual trigger runs `applyDialectic` later.
  // Always-on when sessionManager is present — sections-empty case is a
  // no-op.
  if (deps.sessionManager && db) {
    try {
      const { observer } = setupUserMdObserver({
        db: db.getDb(),
        profile: 'default',
      });
      deps.sessionManager.setUserMdObserver(observer);
    } catch (err) {
      console.warn('[user-md] observer setup failed', err);
    }
  }

  return orchestrator;
}

/** Default allowed engine ID prefixes — configurable via OrchestratorConfig.workerModelAllowlist. */
const DEFAULT_WORKER_MODEL_ALLOWLIST = ['claude-', 'gpt-', 'gemini-', 'mock/', 'openrouter/', 'anthropic/'];

/**
 * Async variant of createOrchestrator — delegates to the sync version with
 * yield points so the TUI render loop can paint spinner frames.
 *
 * Use this from TUI only. CLI/tests should use the sync createOrchestrator.
 *
 * NOTE: Previously this was a full copy of createOrchestrator that had diverged
 * (missing economy, extensible thinking, provider trust). Now it delegates to
 * ensure feature parity.
 */
export async function createOrchestratorAsync(
  config: OrchestratorConfig,
  onProgress?: (message: string) => void,
): Promise<Orchestrator> {
  const { yieldFrame } = await import('./factory-utils.ts');

  onProgress?.('Opening database...');
  await yieldFrame();

  onProgress?.('Creating components...');
  await yieldFrame();

  const orchestrator = createOrchestrator(config);

  onProgress?.('Ready');
  return orchestrator;
}

/**
 * Auto-register existing providers as WorkerProfiles.
 *
 * Policy:
 *   'earn':           newcomers register as `probation`. If the DB already has
 *                    ≥ probationMinTasks traces for a provider, that provider
 *                    is grandfathered to `active` (evidence-backed). Opt-in for
 *                    multi-provider fleets (A7 — earn trust from evidence).
 *   'grandfather' (default): all newcomers register as `active` — required for
 *                    single-provider installs, where probation + I10 would
 *                    withhold every verified mutation with no promotion path.
 *
 * Also registers non-LLM engines from engineRegistry so fleet governance
 * (WorkerLifecycle, WorkerSelector, CapabilityModel) can track them.
 */
/**
 * Bootstrap THE Vinyan Agent identity (workspace singleton).
 *
 * On first call per workspace: inserts default row with instance UUID,
 * display name, and VINYAN.md link. On subsequent calls: merges
 * `vinyan.json` agent.preferences into the DB (config-first precedence).
 */
function bootstrapAgentProfile(store: AgentProfileStore, workspace: string, config: OrchestratorConfig): AgentProfile {
  const instanceId = resolveInstanceId(workspace);

  // Read VINYAN.md path + hash if present (non-fatal if missing)
  let vinyanMdPath: string | undefined;
  let vinyanMdHash: string | undefined;
  try {
    const mem = loadInstructionMemory(workspace);
    if (mem) {
      vinyanMdPath = mem.filePath;
      // mem.contentHash is already SHA-256 of merged content
      vinyanMdHash = `sha256:${mem.contentHash}`;
    }
  } catch {
    /* no VINYAN.md — skip link */
  }

  // Pull config overrides
  let configAgent:
    | {
        display_name?: string;
        description?: string;
        preferences?: {
          approval_mode?: AgentPreferences['approvalMode'];
          verbosity?: AgentPreferences['verbosity'];
          default_thinking_level?: AgentPreferences['defaultThinkingLevel'];
          language?: AgentPreferences['language'];
        };
      }
    | undefined;
  try {
    const loaded = loadConfig(workspace);
    configAgent = (loaded as { agent?: typeof configAgent }).agent;
  } catch {
    /* no config → defaults */
  }

  // First-bootstrap or idempotent load
  store.loadOrCreate({
    instanceId,
    workspace,
    displayNameOverride: configAgent?.display_name,
    descriptionOverride: configAgent?.description,
    vinyanMdPath,
    vinyanMdHash,
  });

  // Apply config preferences on every boot (source-of-truth is the config file
  // when present; DB is a fallback for runtime-mutable state).
  const cp = configAgent?.preferences;
  if (cp) {
    const partial: Partial<AgentPreferences> = {};
    if (cp.approval_mode) partial.approvalMode = cp.approval_mode;
    if (cp.verbosity) partial.verbosity = cp.verbosity;
    if (cp.default_thinking_level) partial.defaultThinkingLevel = cp.default_thinking_level;
    if (cp.language) partial.language = cp.language;
    if (Object.keys(partial).length > 0) store.updatePreferences(partial);
  }

  // Refresh VINYAN.md link on every boot (path may have changed)
  store.updateVinyanMdLink(vinyanMdPath ?? null, vinyanMdHash ?? null);

  return store.get()!;
}

/**
 * Collect declared capabilities for A2A advertisement:
 *   - oracle names (from oracleGate)
 *   - engine IDs (from registry)
 *   - MCP server identifiers (from mcpClientPool)
 * Called from the factory after all components are wired.
 */
function collectDeclaredCapabilities(deps: {
  oracleNames?: string[];
  engineIds?: string[];
  mcpServerIds?: string[];
}): string[] {
  const caps: string[] = [];
  for (const name of deps.oracleNames ?? []) caps.push(`oracle:${name}`);
  for (const id of deps.engineIds ?? []) caps.push(`engine:${id}`);
  for (const id of deps.mcpServerIds ?? []) caps.push(`mcp:${id}`);
  return caps;
}

/**
 * Outcome of attempting to register a single engine as a worker. Surfaced
 * for tests + observability so callers can distinguish "skipped because
 * utility tier" from "skipped because allowlist" from "actually created".
 */
export type WorkerRegistrationOutcome =
  | 'created'
  | 'already-exists'
  | 'excluded-utility-tier'
  | 'excluded-by-allowlist';

interface WorkerRegistrationDeps {
  workerStore: WorkerStore;
  bus: VinyanBus;
  allowlist: string[];
  resolveBootstrapStatus: (workerId: string) => 'active' | 'probation';
}

/**
 * Build the canonical EngineProfile for a Reasoning Engine. Encapsulates
 * the LLM-vs-non-LLM defaults so both startup batch and bus-driven post-
 * startup registration produce identical row shapes.
 */
function buildEngineProfile(engine: ReasoningEngine, status: 'active' | 'probation'): EngineProfile {
  const isLLM = engine.engineType === 'llm';
  return {
    id: workerIdForEngine(engine.id),
    config: {
      modelId: engine.id,
      temperature: isLLM ? 0.7 : 0,
      systemPromptTemplate: isLLM ? 'default' : 'none',
      maxContextTokens: engine.maxContextTokens,
      engineType: engine.engineType,
      capabilitiesDeclared: engine.capabilities,
      // Tier is exposed on the worker config so the dashboard can group/filter
      // engines by their dispatch class without re-deriving from the id pattern.
      tier: engine.tier,
    },
    status,
    createdAt: Date.now(),
    demotionCount: 0,
  };
}

/**
 * Register one engine as a worker profile. Idempotent: returns
 * `'already-exists'` when the profile is already present so concurrent
 * paths (startup batch + bus listener) can both call this safely.
 *
 * Honours two exclusions, kept consistent across paths:
 *   - tool-uses tier: utility provider for intent resolver / remediation,
 *     not a general worker. Existing entries get demoted with a fixed
 *     reason so the dashboard surfaces the exclusion.
 *   - model allowlist: operator-controlled (empty = no filter).
 */
export function tryRegisterEngineAsWorker(
  engine: ReasoningEngine,
  deps: WorkerRegistrationDeps,
): WorkerRegistrationOutcome {
  const workerId = workerIdForEngine(engine.id);

  if (engine.tier === 'tool-uses') {
    const stale = deps.workerStore.findById(workerId);
    if (stale && stale.status !== 'demoted') {
      deps.workerStore.updateStatus(workerId, 'demoted', 'tool-uses tier excluded from worker pool');
    }
    return 'excluded-utility-tier';
  }

  if (deps.allowlist.length > 0 && !deps.allowlist.some((p) => engine.id.startsWith(p))) {
    console.warn(`[vinyan] Skipping worker registration for '${engine.id}' — not in model allowlist`);
    return 'excluded-by-allowlist';
  }

  if (deps.workerStore.findById(workerId)) return 'already-exists';

  const profile = buildEngineProfile(engine, deps.resolveBootstrapStatus(workerId));
  deps.workerStore.insert(profile);
  deps.bus.emit('profile:registered', { kind: 'worker', id: profile.id });
  return 'created';
}

/**
 * Subscribe `workerStore` to the registry bus so engines registered
 * post-startup (synthetic agents, dynamically-wired Z3, etc.) get a worker
 * profile without waiting for the next process restart. Returns an
 * unsubscribe handle that the orchestrator close path detaches.
 *
 * Symmetric: `engine:deregistered` marks the worker `retired` so the
 * dashboard's lifecycle view stays accurate. Already-retired and demoted
 * workers are left untouched.
 */
export function attachEngineLifecycleListener(
  engineRegistry: ReasoningEngineRegistry,
  deps: WorkerRegistrationDeps,
): () => void {
  const onRegistered = (event: { engineId: string }) => {
    const engine = engineRegistry.get(event.engineId);
    if (engine) tryRegisterEngineAsWorker(engine, deps);
  };
  const onDeregistered = (event: { engineId: string }) => {
    const workerId = workerIdForEngine(event.engineId);
    const worker = deps.workerStore.findById(workerId);
    if (!worker) return;
    if (worker.status === 'retired' || worker.status === 'demoted') return;
    deps.workerStore.updateStatus(workerId, 'retired', 'engine deregistered');
  };
  const offRegistered = deps.bus.on('engine:registered', onRegistered);
  const offDeregistered = deps.bus.on('engine:deregistered', onDeregistered);
  return () => {
    offRegistered();
    offDeregistered();
  };
}

function autoRegisterWorkers(
  registry: LLMProviderRegistry,
  workerStore: WorkerStore,
  bus: VinyanBus,
  allowlist: string[] = DEFAULT_WORKER_MODEL_ALLOWLIST,
  engineRegistry?: ReasoningEngineRegistry,
  policy: 'earn' | 'grandfather' = 'grandfather',
  probationMinTasks = 30,
): void {
  const resolveBootstrapStatus = (workerId: string): 'active' | 'probation' => {
    if (policy === 'grandfather') return 'active';
    // Earn policy: grandfather only when DB has sufficient traces for this id.
    try {
      const stats = workerStore.getStats(workerId);
      return stats.totalTasks >= probationMinTasks ? 'active' : 'probation';
    } catch {
      return 'probation';
    }
  };
  const deps: WorkerRegistrationDeps = { workerStore, bus, allowlist, resolveBootstrapStatus };

  // Wrap each LLM provider in an LLMReasoningEngine adapter so the LLM and
  // non-LLM paths share a single registration helper. Functionally identical
  // to constructing a profile inline — the wrapper only normalises the
  // shape so `tryRegisterEngineAsWorker` doesn't need a discriminator.
  for (const provider of registry.listProviders()) {
    tryRegisterEngineAsWorker(new LLMReasoningEngine(provider), deps);
  }

  // Non-LLM engines from the unified registry. The shared helper handles the
  // idempotency check so engines already covered above are no-ops here.
  if (engineRegistry) {
    for (const engine of engineRegistry.listEngines()) {
      if (engine.engineType === 'llm') continue; // covered by the LLM loop above
      tryRegisterEngineAsWorker(engine, deps);
    }
  }
}

/** Providers configured in the environment, behind quota governance. */
export function createDefaultRegistry(bus?: import('../core/bus.ts').VinyanBus): LLMProviderRegistry {
  const registry = new LLMProviderRegistry();

  // Try OpenRouter first (no SDK dependency, just fetch)
  try {
    registerOpenRouterProviders(registry, undefined, bus ? { bus } : {});
  } catch {
    // OpenRouter not available (missing API key)
  }

  // Try Anthropic SDK as fallback
  if (registry.listProviders().length === 0) {
    try {
      const provider = createAnthropicProvider(bus ? { bus } : {});
      if (provider) registry.register(provider);
    } catch {
      // Anthropic SDK not available
    }
  }

  // Outbound provider governance — every provider call from now on flows
  // through the wrapper: 429/RESOURCE_EXHAUSTED is normalized, the failing
  // quota bucket is cooled down in the shared `ProviderHealthStore`, and the
  // registry's selection skips the cooled provider until its retry-after
  // window expires. Without this wrapper Vinyan keeps re-picking the
  // exhausted Gemma free-tier and emits a retry storm.
  const healthStore = new ProviderHealthStore(bus ? { bus } : {});
  applyGovernanceToRegistry(registry, { healthStore, ...(bus ? { bus } : {}) });

  return registry;
}
