/**
 * Sleep Cycle Runner — periodic offline analysis of execution traces.
 *
 * Frequency-based pattern detection with statistical significance filtering.
 * Extracts anti-patterns (approaches that consistently fail) and success
 * patterns (approaches that consistently outperform alternatives).
 *
 * Algorithm per TDD §12B:
 * 1. Trigger every N sessions (default: 20)
 * 2. Group traces by taskTypeSignature
 * 3. Anti-pattern: approach X fails on task Y ≥80% → Wilson LB ≥ 0.6
 * 4. Success pattern: approach A beats B by ≥25% composite → Wilson LB ≥ 0.15
 * 5. Minimum support: ≥5 observations, ≥3 distinct sessions
 * 6. Exponential decay on pattern weights
 *
 * Source of truth: spec/tdd.md §12B (Sleep Cycle Algorithm)
 */

import type { VinyanBus } from '../core/bus.ts';
import { simpleGlobMatch } from '../core/glob.ts';
import type { AgentProposalStore } from '../db/agent-proposal-store.ts';
import type { ComprehensionStore } from '../db/comprehension-store.ts';
import type { PatternStore } from '../db/pattern-store.ts';
import type { RuleStore } from '../db/rule-store.ts';
import type { TraceStore } from '../db/trace-store.ts';
import type { CostLedger } from '../economy/cost-ledger.ts';
import { CostPatternMiner } from '../economy/cost-pattern-miner.ts';
import type { MarketScheduler } from '../economy/market/market-scheduler.ts';
import { analyzeCounterfactuals, buildQualityLookup, summarizeByTaskType } from '../evolution/counterfactual.ts';
import { generateRule } from '../evolution/rule-generator.ts';
import type { CommonSenseRegistry } from '../oracle/commonsense/registry.ts';
import type { AgentRegistry } from '../orchestrator/agents/registry.ts';
import { minePersistentAgentProposals } from '../orchestrator/capabilities/agent-proposals.ts';
import type { ComprehensionCalibrator } from '../orchestrator/comprehension/learning/calibrator.ts';
import { mineComprehension } from '../orchestrator/comprehension/learning/miner.ts';
import { checkDataGate, type DataGateStats, type DataGateThresholds } from '../orchestrator/data-gate.ts';
import type { SkillManager } from '../orchestrator/skill-manager.ts';
import type { EvolutionaryRule, ExecutionTrace, ExtractedPattern, SleepCycleConfig } from '../orchestrator/types.ts';
import { clusterByApproach } from './approach-similarity.ts';
import { correlationToPattern, findFailureCorrelations } from './cross-task-analyzer.ts';
import {
  computeDecay,
  createExperimentState,
  type DecayExperimentState,
  getActiveDecayFunction,
  recordCycleScore,
} from './decay-experiment.ts';
import { promoteAllPatterns, promoteCapabilityClaims } from './promotion.ts';
import { wilsonLowerBound } from './wilson.ts';

const DEFAULT_CONFIG: SleepCycleConfig = {
  intervalSessions: 20,
  minTracesForAnalysis: 100,
  patternMinFrequency: 5,
  patternMinConfidence: 0.6,
  decayHalfLifeSessions: 50,
};

const PROMOTE_CAPABILITY_RULE_RETIRE_REASON =
  'I12: promote-capability rules are sleep-cycle-only; capability claims are promoted by promoteCapabilityClaims()';

/** Stands in for the approach of a trace that recorded none (e.g. it changed no file). */
const NO_APPROACH = 'default';

/**
 * Choose at most one success pattern per task type to turn into a skill.
 *
 * Patterns are pairwise ("A beats B"), so with three approaches the runner-up
 * also has a winning pattern. Only an approach no other one beat qualifies;
 * among several, `isHeld` (already the current skill) wins, then confidence.
 */
function pickSkillPatterns(
  patterns: readonly ExtractedPattern[],
  isHeld: (pattern: ExtractedPattern) => boolean,
): Set<ExtractedPattern> {
  const wins = patterns.filter((p) => p.type === 'success-pattern' && p.approach && p.approach !== NO_APPROACH);
  const beaten = new Set(wins.map((p) => JSON.stringify([p.taskTypeSignature, p.comparedApproach])));
  const best = new Map<string, ExtractedPattern>();
  for (const p of wins) {
    if (beaten.has(JSON.stringify([p.taskTypeSignature, p.approach]))) continue;
    const current = best.get(p.taskTypeSignature);
    const better = !current || (isHeld(p) === isHeld(current) ? p.confidence > current.confidence : isHeld(p));
    if (better) best.set(p.taskTypeSignature, p);
  }
  return new Set(best.values());
}

/**
 * Book-integration Wave 2.3: termination sentinel defaults.
 *
 * The sentinel is a rule-based "stop pounding on this" guard — if the sleep
 * cycle runs N times in a row and produces zero measurable change (no new
 * patterns, no rules generated or promoted, no skills created), it goes
 * dormant until an underlying data signal moves. This prevents a permanent
 * no-op loop from burning wall-clock time on every session interval and
 * replaces the overview's data-gate-only check (which only guards the
 * INITIAL run) with a continuous progress check.
 *
 * Axiom safety:
 *   A3 — pure rule-based counter + comparison. No LLM in the termination path.
 */
const DEFAULT_SENTINEL_MAX_NOOP_CYCLES = 5;

export interface SleepCycleResult {
  cycleId: string;
  patterns: ExtractedPattern[];
  tracesAnalyzed: number;
  antiPatterns: number;
  successPatterns: number;
  decayedPatterns: number;
  rulesPromoted: number;
  /**
   * M4.5 — Number of patterns promoted to commonsense rules in this cycle
   * (Wilson 0.95 + walk-forward + matcher gates passed in promotion.ts).
   * Always 0 when no `commonsenseRegistry` is wired.
   */
  commonsensePromoted: number;
  /**
   * Capability-First Phase D — number of capability claims promoted onto
   * stable agents in this cycle. Always 0 when no `agentRegistry` is wired.
   */
  capabilitiesPromoted: number;
  /** Capability-First Phase 5 — pending persistent custom agent proposals created. */
  agentProposalsCreated: number;
  costPatternsFound: number;
  marketPhaseEvaluated: boolean;
  /** Thinking readiness verdict — reported when enough traces exist. `undefined` when gate not evaluated. */
  thinkingReadinessVerdict?: import('../orchestrator/thinking/thinking-readiness-gate.ts').ThinkingReadinessVerdict;
  /**
   * Wave 2.3: set when the termination sentinel short-circuits the run.
   * `'sentinel-dormant'` means the cycle was skipped because the previous
   * run-chain produced no measurable progress. Dashboards / tests use this
   * to distinguish "skipped because no work" from "skipped by data gate".
   */
  skippedBy?: 'data-gate' | 'sentinel-dormant';
}

export class SleepCycleRunner {
  private traceStore: TraceStore;
  private patternStore: PatternStore;
  private config: SleepCycleConfig;
  private skillManager?: SkillManager;
  private ruleStore?: RuleStore;
  private bus?: VinyanBus;
  private workerStore?: import('../db/worker-store.ts').WorkerStore;
  private workerLifecycle?: import('../orchestrator/fleet/worker-lifecycle.ts').WorkerLifecycle;
  private localOracleProfileStore?: import('../db/local-oracle-profile-store.ts').LocalOracleProfileStore;
  private localOracleLifecycle?: import('../orchestrator/profile/profile-lifecycle.ts').ProfileLifecycle<
    import('../orchestrator/profile/local-oracle-gates.ts').LocalOracleProfile
  >;
  private knowledgeExchange?: import('../a2a/knowledge-exchange.ts').KnowledgeExchangeManager;
  private costLedger?: CostLedger;
  /**
   * E2.4 gate: promote mined cost patterns into evolution rules. Default
   * false — cost accounting runs by default, and mining must stay
   * observational unless an operator opts in via
   * `economy.patterns.generate_rules`.
   */
  private costRuleGeneration: boolean;
  private marketScheduler?: MarketScheduler;
  private agentEvolution?: import('../orchestrator/agent-context/agent-evolution.ts').AgentEvolution;
  private agentRegistry?: Pick<AgentRegistry, 'getAgent' | 'mergeCapabilityClaims'>;
  private agentProposalStore?: AgentProposalStore;
  private skillPromoterDeps?: {
    skillOutcomeStore: import('../db/skill-outcome-store.ts').SkillOutcomeStore;
    workspace: string;
    registry: AgentRegistry;
  };
  /**
   * Phase A3-followup — role-protocol step EMA mining. When set,
   * sleep-cycle reads `role_protocol_run` rows once per cycle and
   * emits `role-protocol:step_ema` for each tuple that meets the
   * observation threshold. Best-effort: any failure is swallowed.
   */
  private roleProtocolEmaDeps?: {
    runStore: import('../db/role-protocol-run-store.ts').RoleProtocolRunStore;
    /** Registered protocol ids the EMA should scope itself to. */
    protocolIds: readonly string[];
    bus: import('../core/bus.ts').VinyanBus;
  };
  /**
   * Phase-15 (Item 4) — skill tier graduation hook. When set, every
   * scheduled `run()` reads outcome rows per persona, looks up current
   * `confidence_tier` per skill from disk, evaluates Wilson LB-based
   * decisions via `decideTierGraduations`, and applies them. Each tier
   * change rewrites SKILL.md (recompute contentHash) and appends a
   * `skill_trust_ledger` row referencing both old + new hashes.
   */
  private skillTierPromoterDeps?: {
    skillOutcomeStore: import('../db/skill-outcome-store.ts').SkillOutcomeStore;
    registry: AgentRegistry;
    artifactStore: import('../skills/artifact-store.ts').SkillArtifactStore;
    ledger: import('../db/skill-trust-ledger-store.ts').SkillTrustLedgerStore;
    profile: string;
  };
  /** Phase-15: monotonic counter incremented every cycle that the tier
   *  promoter runs, plus per-skill last-graduated-at run counts. Pure
   *  in-memory; resets on restart, which gives skills a fresh grace
   *  period — same intentional reset-on-restart pattern as `ineffectiveCycles`. */
  private tierGraduationRunCount = 0;
  private tierGraduationCooldown: Map<string, number> = new Map();
  /**
   * Phase-10: optional autonomous skill creator hook. When set, every
   * scheduled `run()` (a) feeds the creator's persona-keyed windows from
   * SkillOutcomeStore via `feedSkillOutcomesToCreator`, then (b) iterates
   * unique (persona, taskSignature) pairs and invokes `creator.tryDraftFor`
   * for each — opportunity for autonomous skill drafts when windows qualify.
   *
   * Phase-10 ships only the scheduling machinery; Phase-11 will wire a real
   * `DraftGenerator` (LLM) + `critic` (different engine) so drafts actually
   * fire and pass through the gate/critic/promotion-rule pipeline.
   */
  private autonomousCreatorDeps?: {
    creator: import('../skills/autonomous/creator.ts').AutonomousSkillCreator;
    skillOutcomeStore: import('../db/skill-outcome-store.ts').SkillOutcomeStore;
    registry: AgentRegistry;
  };
  /**
   * Hybrid skill redesign — bridge from simple-layer skills to heavy
   * epistemic-layer SKILL.md. When set, every scheduled `run()` invokes
   * `runSimpleSkillPromoter` which evaluates outcome aggregates per simple
   * skill and writes a heavy-schema SKILL.md for those that meet the
   * promotion threshold (≥15 trials AND ≥0.8 success rate).
   *
   * Independent of `setSkillPromoter` (acquired→bound) and `setSkillTierPromoter`
   * (tier graduation) — those operate on heavy-layer skills, this one
   * promotes simple → heavy as the entry point into the audited stack.
   */
  private simpleSkillPromoterDeps?: {
    registry: import('../skills/simple/registry.ts').SimpleSkillRegistry;
    outcomeStore: import('../db/skill-outcome-store.ts').SkillOutcomeStore;
    artifactStore: import('../skills/artifact-store.ts').SkillArtifactStore;
    ledger: import('../db/skill-trust-ledger-store.ts').SkillTrustLedgerStore;
    profile: string;
  };
  /** Optional comprehension substrate — when both present, the cycle
   *  emits `comprehension:mining_completed` with B1–B3 insights. */
  private comprehensionStore?: ComprehensionStore;
  private comprehensionCalibrator?: ComprehensionCalibrator;
  private decayExperiment: DecayExperimentState;
  /** Intentionally in-memory — reset-on-restart gives rules a fresh grace period
   * after environmental changes that may make previously ineffective rules effective again. */
  private ineffectiveCycles: Map<string, number> = new Map();
  /**
   * Wave 2.3 (book-integration): termination-sentinel state.
   *
   * `consecutiveNoopCycles` counts back-to-back runs that produced zero
   * measurable change. `lastObservedTraceCount` snapshots the trace store
   * size so the sentinel can wake up whenever new evidence arrives.
   *
   * Rationale: before this change, the sleep cycle could run forever on an
   * empty data set — the data-gate only guards the FIRST run, not the
   * steady state. A3 (deterministic governance) wants every loop to have
   * an explicit termination rule; this is it, localized to sleep-cycle
   * per overview §8 Q4's default scope.
   */
  private consecutiveNoopCycles = 0;
  private lastObservedTraceCount = 0;
  /**
   * Wave 5.4: sentinel max-noop-cycles is now a constructor option,
   * not a class constant. Default is DEFAULT_SENTINEL_MAX_NOOP_CYCLES;
   * tests can pass a smaller number (e.g. 2) to exercise the dormant
   * path without running 5 full cycles. Read-only after construction
   * so the sentinel contract stays predictable.
   */
  private readonly sentinelMaxNoopCycles: number;

  constructor(options: {
    traceStore: TraceStore;
    patternStore: PatternStore;
    config?: Partial<SleepCycleConfig>;
    skillManager?: SkillManager;
    ruleStore?: RuleStore;
    bus?: VinyanBus;
    workerStore?: import('../db/worker-store.ts').WorkerStore;
    workerLifecycle?: import('../orchestrator/fleet/worker-lifecycle.ts').WorkerLifecycle;
    /** Unified profile: local oracle FSM — part of the AgentProfile ultraplan. */
    localOracleProfileStore?: import('../db/local-oracle-profile-store.ts').LocalOracleProfileStore;
    localOracleLifecycle?: import('../orchestrator/profile/profile-lifecycle.ts').ProfileLifecycle<
      import('../orchestrator/profile/local-oracle-gates.ts').LocalOracleProfile
    >;
    knowledgeExchange?: import('../a2a/knowledge-exchange.ts').KnowledgeExchangeManager;
    costLedger?: CostLedger;
    /** `economy.patterns.generate_rules` — default false. */
    costRuleGeneration?: boolean;
    marketScheduler?: MarketScheduler;
    /** Agent Context Layer: periodic agent identity refinement during sleep cycle. */
    agentEvolution?: import('../orchestrator/agent-context/agent-evolution.ts').AgentEvolution;
    /** Capability-First Phase D: registry sink for statistically promoted capability claims. */
    agentRegistry?: Pick<AgentRegistry, 'getAgent' | 'mergeCapabilityClaims'>;
    /** Capability-First Phase 5: quarantined custom-agent proposal sink. */
    agentProposalStore?: AgentProposalStore;
    /** Comprehension substrate — pass BOTH to enable mining. Optional: if
     *  either is missing the mining step silently no-ops. */
    comprehensionStore?: ComprehensionStore;
    comprehensionCalibrator?: ComprehensionCalibrator;
    /**
     * Wave 5.4: override the default max no-op cycles before the
     * termination sentinel goes dormant. Default: 5. Smaller values
     * surface "dormant" faster in tests; larger values are more
     * forgiving on real workloads where a single empty-data window
     * shouldn't suppress the next run.
     */
    sentinelMaxNoopCycles?: number;
    /**
     * M4.5 — Optional CommonSense Registry. When wired, after pattern
     * mining the runner calls `promoteAllPatterns()` to promote eligible
     * patterns into commonsense rules (Wilson 0.95 + walk-forward + matcher
     * gates). Absent → no commonsense promotion.
     * See docs/design/commonsense-substrate-system-design.md §6 (M4).
     */
    commonsenseRegistry?: CommonSenseRegistry;
    /**
     * Phase C2 — workspace root for periodic knowledge-index rebuild.
     * When set, the runner regenerates `<workspace>/.vinyan/knowledge-index.md`
     * at the end of each cycle so the catalog stays current with code drift.
     * Absent → no-op. See docs/design/knowledge-loop-rfc.md §6.
     */
    knowledgeIndexWorkspace?: string;
    /**
     * T5 (Yinyan per-task-type thinking calibration). When wired, after
     * the global thinking-readiness gate runs, the calibrator promotes
     * per-(taskType, mode) entries into `thinking.budget_table` via
     * `parameterStore.set(...)`. Absent → no-op; the budget table stays
     * empty and the compiler continues using profile defaults for every
     * task type. Wiring is OPT-IN at construction so deployments without
     * a wired ParameterStore (early-bring-up, in-memory tests) are
     * unaffected.
     */
    parameterStore?: import('../orchestrator/adaptive-params/parameter-store.ts').ParameterStore;
  }) {
    this.traceStore = options.traceStore;
    this.patternStore = options.patternStore;
    this.config = { ...DEFAULT_CONFIG, ...options.config };
    this.skillManager = options.skillManager;
    this.ruleStore = options.ruleStore;
    this.bus = options.bus;
    this.workerStore = options.workerStore;
    this.workerLifecycle = options.workerLifecycle;
    this.localOracleProfileStore = options.localOracleProfileStore;
    this.localOracleLifecycle = options.localOracleLifecycle;
    this.knowledgeExchange = options.knowledgeExchange;
    this.costLedger = options.costLedger;
    this.costRuleGeneration = options.costRuleGeneration ?? false;
    this.marketScheduler = options.marketScheduler;
    this.agentEvolution = options.agentEvolution;
    this.agentRegistry = options.agentRegistry;
    this.agentProposalStore = options.agentProposalStore;
    this.comprehensionStore = options.comprehensionStore;
    this.comprehensionCalibrator = options.comprehensionCalibrator;
    this.decayExperiment = createExperimentState();
    this.sentinelMaxNoopCycles = options.sentinelMaxNoopCycles ?? DEFAULT_SENTINEL_MAX_NOOP_CYCLES;
    this.commonsenseRegistry = options.commonsenseRegistry;
    this.knowledgeIndexWorkspace = options.knowledgeIndexWorkspace;
    this.parameterStore = options.parameterStore;
  }

  /**
   * T5 — late-bind the parameter store. Used by the orchestrator factory
   * because the SleepCycleRunner is constructed BEFORE `ParameterStore`
   * is wired (the factory has a layered init order that pre-dates T5).
   * Idempotent: re-binding the same store is a no-op; binding a
   * different store overwrites the previous reference. Calling this is
   * the ONLY way to enable the per-task-type budget-table calibration
   * after construction.
   */
  attachParameterStore(store: import('../orchestrator/adaptive-params/parameter-store.ts').ParameterStore): void {
    this.parameterStore = store;
  }

  /** Phase C2: workspace root for periodic knowledge-index rebuild (optional). */
  private readonly knowledgeIndexWorkspace?: string;
  /** T5 calibrator: optional parameter-store sink for the thinking budget table. */
  private parameterStore?: import('../orchestrator/adaptive-params/parameter-store.ts').ParameterStore;

  /** M4.5 — registry handle, optional. Set via constructor or post-wiring. */
  private commonsenseRegistry?: CommonSenseRegistry;

  /** Test/post-construction wiring for the commonsense registry. */
  setCommonsenseRegistry(registry: CommonSenseRegistry): void {
    this.commonsenseRegistry = registry;
  }

  /** Set agent evolution for post-construction wiring (when capabilityModel is available). */
  setAgentEvolution(evolution: import('../orchestrator/agent-context/agent-evolution.ts').AgentEvolution): void {
    this.agentEvolution = evolution;
  }

  /** Set stable-agent registry for post-construction wiring (factory loads agents later). */
  setAgentRegistry(registry: Pick<AgentRegistry, 'getAgent' | 'mergeCapabilityClaims'>): void {
    this.agentRegistry = registry;
  }

  /** Set custom-agent proposal store for post-construction wiring. */
  setAgentProposalStore(store: AgentProposalStore): void {
    this.agentProposalStore = store;
  }

  /**
   * Phase-7: attach the skill-promoter dependencies. When set, every
   * scheduled `run()` invokes `proposeAcquiredToBoundPromotions` and
   * applies the proposals (acquired→bound promotion). Failures are
   * swallowed — promotion is observational, never fails a sleep cycle.
   */
  setSkillPromoter(deps: {
    skillOutcomeStore: import('../db/skill-outcome-store.ts').SkillOutcomeStore;
    workspace: string;
    registry: AgentRegistry;
  }): void {
    this.skillPromoterDeps = deps;
  }

  /**
   * Phase A3-followup — wire role-protocol step EMA mining.
   * Called by the factory once the role-protocol registry is loaded.
   * Best-effort: when invoked with a missing store, the cycle's EMA
   * step silently no-ops.
   */
  setRoleProtocolEma(deps: {
    runStore: import('../db/role-protocol-run-store.ts').RoleProtocolRunStore;
    protocolIds: readonly string[];
    bus: import('../core/bus.ts').VinyanBus;
  }): void {
    this.roleProtocolEmaDeps = deps;
  }

  /**
   * Phase-15 (Item 4) — attach the skill tier graduation hook. Mirrors
   * `setSkillPromoter` but operates on `confidence_tier` rather than skill
   * scope (acquired→bound). Both hooks coexist on the cycle: scope
   * promotion runs first, then tier graduation observes the same outcome
   * rows from a different angle. Best-effort: failures swallowed.
   */
  setSkillTierPromoter(deps: {
    skillOutcomeStore: import('../db/skill-outcome-store.ts').SkillOutcomeStore;
    registry: AgentRegistry;
    artifactStore: import('../skills/artifact-store.ts').SkillArtifactStore;
    ledger: import('../db/skill-trust-ledger-store.ts').SkillTrustLedgerStore;
    profile: string;
  }): void {
    this.skillTierPromoterDeps = deps;
  }

  /**
   * Phase-10: attach the autonomous skill creator hook. When set, every
   * scheduled `run()` feeds creator windows from SkillOutcomeStore and
   * iterates persona-keyed (persona, taskSignature) pairs, calling
   * `creator.tryDraftFor()` per pair. Best-effort: any failure is swallowed.
   *
   * Phase-10 ships only this hook. Production wiring of a real
   * `DraftGenerator` (LLM) lives in Phase 11; until then the factory leaves
   * `autonomousCreatorDeps` unset and the hook is inert.
   */
  setAutonomousSkillCreator(deps: {
    creator: import('../skills/autonomous/creator.ts').AutonomousSkillCreator;
    skillOutcomeStore: import('../db/skill-outcome-store.ts').SkillOutcomeStore;
    registry: AgentRegistry;
  }): void {
    this.autonomousCreatorDeps = deps;
  }

  /**
   * Hybrid skill redesign — register the simple→heavy graduation bridge.
   * Every scheduled `run()` evaluates loaded simple skills against the
   * outcome store and promotes any that meet the threshold.
   */
  setSimpleSkillPromoter(deps: {
    registry: import('../skills/simple/registry.ts').SimpleSkillRegistry;
    outcomeStore: import('../db/skill-outcome-store.ts').SkillOutcomeStore;
    artifactStore: import('../skills/artifact-store.ts').SkillArtifactStore;
    ledger: import('../db/skill-trust-ledger-store.ts').SkillTrustLedgerStore;
    profile: string;
  }): void {
    this.simpleSkillPromoterDeps = deps;
  }

  /**
   * Post-construction wiring for the comprehension substrate. Factory
   * creates `ComprehensionCalibrator` after `SleepCycleRunner` (GAP#1
   * ordering), so this lets us attach the substrate without
   * reorganizing the whole factory.
   */
  setComprehensionSubstrate(store: ComprehensionStore, calibrator: ComprehensionCalibrator): void {
    this.comprehensionStore = store;
    this.comprehensionCalibrator = calibrator;
  }

  /** Returns the configured session interval for triggering sleep cycles. */
  getInterval(): number {
    return this.config.intervalSessions;
  }

  /**
   * Run one sleep cycle. Returns extracted patterns.
   * Checks data gate before proceeding.
   */
  async run(): Promise<SleepCycleResult> {
    // Book-integration follow-up: add a 4-char random suffix so back-to-
    // back runs within the same millisecond cannot collide on the
    // pattern store's PRIMARY KEY. The old `cycle-${Date.now()}` shape
    // was a latent bug that surfaced in the termination-sentinel test
    // where six cycles may run inside one event-loop turn.
    const cycleId = `cycle-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

    // Check data gate
    const stats = this.gatherStats();
    const gate = checkDataGate('sleep_cycle', stats, this.getThresholds());
    if (!gate.satisfied) {
      return {
        cycleId,
        patterns: [],
        tracesAnalyzed: 0,
        antiPatterns: 0,
        successPatterns: 0,
        decayedPatterns: 0,
        rulesPromoted: 0,
        commonsensePromoted: 0,
        capabilitiesPromoted: 0,
        agentProposalsCreated: 0,
        costPatternsFound: 0,
        marketPhaseEvaluated: false,
        skippedBy: 'data-gate',
      };
    }

    // Book-integration Wave 2.3: termination sentinel. If the sentinel is
    // dormant AND the trace store hasn't grown since the last productive
    // cycle, there is no reason to re-run analysis — the inputs haven't
    // changed, so the outputs can't change either. The sentinel wakes on
    // any trace-count delta, which is a coarse-but-reliable "new evidence
    // available" signal.
    const currentTraceCount = stats.traceCount;
    if (this.consecutiveNoopCycles >= this.sentinelMaxNoopCycles && currentTraceCount === this.lastObservedTraceCount) {
      this.bus?.emit('observability:alert', {
        detector: 'sleep-cycle-termination-sentinel',
        severity: 'warning',
        message: `sleep cycle dormant: ${this.consecutiveNoopCycles} consecutive no-op cycles, trace count stable at ${currentTraceCount}`,
        metadata: {
          cycleId,
          consecutiveNoopCycles: this.consecutiveNoopCycles,
          traceCount: currentTraceCount,
        },
      });
      // A14 RFC stub (proposed) — emit a structured plateau-detected
      // event so future plateau-adaptation logic can attach without a
      // code change. NOT yet load-bearing: no threshold is lowered today.
      // See `docs/foundation/concept.md` Proposed A14 + agent-vocabulary.md.
      this.bus?.emit('sleep:plateau_detected', {
        cycleId,
        consecutiveNoopCycles: this.consecutiveNoopCycles,
        threshold: this.sentinelMaxNoopCycles,
      });
      return {
        cycleId,
        patterns: [],
        tracesAnalyzed: 0,
        antiPatterns: 0,
        successPatterns: 0,
        decayedPatterns: 0,
        rulesPromoted: 0,
        commonsensePromoted: 0,
        capabilitiesPromoted: 0,
        agentProposalsCreated: 0,
        costPatternsFound: 0,
        marketPhaseEvaluated: false,
        skippedBy: 'sentinel-dormant',
      };
    }

    this.patternStore.recordCycleStart(cycleId);

    // PH3.5: Time-windowed trace analysis — use last 5 cycle windows
    const traces = this.queryTracesTimeWindowed();
    const hasEnoughTraces = traces.length >= this.config.minTracesForAnalysis;

    // Even if not enough traces for new pattern extraction, still backtest existing rules
    if (!hasEnoughTraces) {
      const rulesPromoted = await this.backtestProbationRules(new Set());
      this.patternStore.recordCycleComplete(cycleId, traces.length, 0);
      // Wave 2.3: short-trace path is productive only if it still managed
      // to promote probation rules — otherwise it's a no-op for the
      // termination sentinel.
      if (rulesPromoted > 0) {
        this.consecutiveNoopCycles = 0;
      } else {
        this.consecutiveNoopCycles++;
      }
      this.lastObservedTraceCount = stats.traceCount;
      return {
        cycleId,
        patterns: [],
        tracesAnalyzed: traces.length,
        antiPatterns: 0,
        successPatterns: 0,
        decayedPatterns: 0,
        rulesPromoted,
        commonsensePromoted: 0,
        capabilitiesPromoted: 0,
        agentProposalsCreated: 0,
        costPatternsFound: 0,
        marketPhaseEvaluated: false,
      };
    }

    // Group by task type signature
    const grouped = this.groupByTaskType(traces);

    // Extract patterns
    const newPatterns: ExtractedPattern[] = [];

    for (const [taskSig, taskTraces] of grouped) {
      // Anti-patterns: approach X fails on task Y ≥80%
      const antiPatterns = this.extractAntiPatterns(taskSig, taskTraces);
      newPatterns.push(...antiPatterns);

      // Success patterns: approach A beats B by ≥25% composite
      const successPatterns = this.extractSuccessPatterns(taskSig, taskTraces);
      newPatterns.push(...successPatterns);
    }

    // PH3.5: Cross-task-type correlation analysis
    const crossTaskCorrelations = findFailureCorrelations(
      traces,
      this.config.patternMinFrequency,
      this.config.patternMinConfidence,
    );
    for (const corr of crossTaskCorrelations) {
      newPatterns.push(correlationToPattern(corr));
    }

    // PH4.5: Worker performance patterns — compare workers per task type
    const workerPatterns = this.extractWorkerPerformancePatterns(traces);
    newPatterns.push(...workerPatterns);

    // Store new patterns + feed into Skill Formation (2.5) and Evolution (2.6)
    let skillsCreated = 0;
    let rulesGenerated = 0;
    const newRuleIds = new Set<string>();

    // PH3: Counterfactual routing analysis — generate adjust-threshold rules
    const qualityLookup = buildQualityLookup(traces);
    const cfResults = analyzeCounterfactuals(traces, qualityLookup);
    const cfSummaries = summarizeByTaskType(cfResults);
    for (const summary of cfSummaries) {
      if (summary.suggestedRule && this.ruleStore) {
        this.ruleStore.insert(summary.suggestedRule);
        newRuleIds.add(summary.suggestedRule.id);
        rulesGenerated++;
      }
    }

    // MIN_PATTERN_CONFIDENCE gate — reject patterns below threshold before promotion
    const MIN_PATTERN_CONFIDENCE = this.config.patternMinConfidence;
    const promotablePatterns = newPatterns.filter((p) => p.confidence >= MIN_PATTERN_CONFIDENCE);

    const skillPatterns = pickSkillPatterns(promotablePatterns, (p) => this.skillManager?.holds(p) ?? false);

    for (const pattern of promotablePatterns) {
      this.patternStore.insert(pattern);

      // Phase 2.5: Create skills from success patterns.
      // Phase 3 note: patterns here are fleet-wide (mined across ALL traces),
      // so derived skills enter the shared pool (agent_id NULL). Any agent can
      // fall back to these when they lack an owned match. Agent-scoped patterns
      // (mined from a single specialist's trace slice) would pass agentId here.
      if (this.skillManager && skillPatterns.has(pattern) && !this.skillManager.holds(pattern)) {
        const affectedFiles = this.extractAffectedFilesFromPattern(pattern, traces);
        const depConeHashes = this.skillManager.computeCurrentHashes(affectedFiles);
        const riskScore = this.estimatePatternRisk(pattern, traces);
        this.skillManager.createFromPattern(pattern, riskScore, depConeHashes);
        skillsCreated++;
      }

      // Phase 2.6: Generate rules from all patterns
      if (this.ruleStore) {
        const rule = generateRule(pattern);
        if (rule) {
          this.ruleStore.insert(rule);
          newRuleIds.add(rule.id);
          rulesGenerated++;
        }
      }
    }

    // Phase 2.6 + PH3.3: Backtest probation rules — promote or retire
    // Skip rules generated in this cycle — they need fresh data to validate
    const rulesPromoted = await this.backtestProbationRules(newRuleIds);
    let rulesRetired = 0;

    // PH3.7: Auto-retire active rules with sustained ineffectiveness
    if (this.ruleStore) {
      const { backtestRule, backtestWorkerAssignment } = await import('../evolution/backtester.ts');
      const activeRules = this.ruleStore.findActive();
      for (const rule of activeRules) {
        if (rule.action === 'promote-capability') {
          this.ruleStore.retire(rule.id);
          rulesRetired++;
          this.bus?.emit('evolution:ruleRetired', {
            ruleId: rule.id,
            reason: PROMOTE_CAPABILITY_RULE_RETIRE_REASON,
          });
          continue;
        }

        const bt = this.getTracesForBacktest(rule);
        if (bt.length < 5) continue;
        const result = rule.action === 'assign-worker' ? backtestWorkerAssignment(rule, bt) : backtestRule(rule, bt);
        this.ruleStore.updateEffectiveness(rule.id, result.effectiveness);

        if (result.effectiveness <= 0) {
          const count = this.trackIneffectiveCycle(rule.id);
          if (count >= 3) {
            this.ruleStore.retire(rule.id);
            rulesRetired++;
            this.bus?.emit('evolution:ruleRetired', {
              ruleId: rule.id,
              reason: `Auto-retired: ineffective for ${count} consecutive cycles`,
            });
          }
        } else {
          this.resetIneffectiveCycle(rule.id);
        }
      }
    }

    // GAP-9: Re-verify active skills whose dep-cone may have changed
    if (this.skillManager) {
      this.skillManager.reVerifyStaleSkills();
    }

    // PH4.2: Worker lifecycle transitions — promotion, demotion, re-enrollment
    // WorkerLifecycle emits its own bus events (worker:promoted, worker:demoted, etc.)
    if (this.workerLifecycle && this.workerStore) {
      // Evaluate probation workers for promotion
      const probationWorkers = this.workerStore.findByStatus('probation');
      for (const worker of probationWorkers) {
        this.workerLifecycle.evaluatePromotion(worker.id);
      }

      // Check active workers for demotion
      this.workerLifecycle.checkDemotions();

      // Re-enroll expired demoted workers
      const totalTraces = this.traceStore.count();
      this.workerLifecycle.reEnrollExpired(totalTraces);

      // Emergency reactivation safety net
      this.workerLifecycle.emergencyReactivation();
    }

    // Unified profile: local oracle lifecycle (A7 loop).
    // Drives promotion/demotion based on retrospective accuracy, emitting
    // profile:* events. Read-only vs routing at this step — gate.ts does not
    // yet consult the profile status.
    if (this.localOracleLifecycle && this.localOracleProfileStore) {
      for (const probation of this.localOracleProfileStore.findByStatus('probation')) {
        this.localOracleLifecycle.evaluatePromotion(probation.id);
      }
      this.localOracleLifecycle.checkDemotions();
      this.localOracleLifecycle.reEnrollExpired();
    }

    // Agent Context Layer + Living Agent Soul: evolve agent identities and souls
    if (this.agentEvolution) {
      try {
        const evolutionResult = await this.agentEvolution.evolveAll();
        if (evolutionResult.agentsEvolved > 0 || evolutionResult.soulsEvolved > 0) {
          this.bus?.emit('agent:evolved', {
            cycleId,
            agentsEvolved: evolutionResult.agentsEvolved,
            episodesCompacted: evolutionResult.episodesCompacted,
            personasRefined: evolutionResult.personasRefined,
            skillsGraduated: evolutionResult.skillsGraduated,
            soulsEvolved: evolutionResult.soulsEvolved,
          });
        }
      } catch {
        /* Agent evolution is best-effort — never disrupts sleep cycle */
      }
    }

    // Phase-7: skill promoter — propose acquired→bound for any (persona, skill)
    // pair whose Wilson LB on success rate clears the threshold. Best-effort:
    // any failure here is swallowed so the sleep cycle keeps running.
    if (this.skillPromoterDeps) {
      try {
        const { proposeAcquiredToBoundPromotions, applyPromotions } = await import(
          '../orchestrator/agents/skill-promoter.ts'
        );
        const proposals = proposeAcquiredToBoundPromotions(
          this.skillPromoterDeps.skillOutcomeStore,
          this.skillPromoterDeps.registry,
          this.skillPromoterDeps.workspace,
        );
        if (proposals.length > 0) {
          applyPromotions(this.skillPromoterDeps.workspace, proposals);
        }
      } catch {
        /* Promotion is observational — never disrupts sleep cycle */
      }
    }

    // Phase A3-followup: role-protocol step EMA mining. Reads the
    // role_protocol_run audit table for each registered protocol and
    // emits one `role-protocol:step_ema` event per (persona, protocol,
    // step) tuple that meets the observation threshold. Operators wire
    // dashboards to this topic to spot degrading steps. Best-effort:
    // any failure is swallowed so the sleep cycle keeps running.
    if (this.roleProtocolEmaDeps) {
      try {
        const { computeStepSuccessEMAs } = await import('./role-protocol-ema.ts');
        const records = computeStepSuccessEMAs(this.roleProtocolEmaDeps.runStore, this.roleProtocolEmaDeps.protocolIds);
        for (const record of records) {
          this.roleProtocolEmaDeps.bus.emit('role-protocol:step_ema', {
            personaId: record.personaId,
            protocolId: record.protocolId,
            stepId: record.stepId,
            ema: record.ema,
            observations: record.observations,
            successes: record.successes,
          });
        }
      } catch {
        /* EMA mining is observational — never disrupts sleep cycle */
      }
    }

    // Phase-15 (Item 4): skill tier graduation. Reads outcome rows per
    // persona, looks up current tier per skill from disk, decides via
    // Wilson LB threshold, and rewrites SKILL.md + appends ledger row for
    // each promotion/demotion/quarantine. Best-effort throughout.
    if (this.skillTierPromoterDeps) {
      try {
        this.tierGraduationRunCount += 1;
        const { decideTierGraduations } = await import('../skills/autonomous/tier-graduation.ts');
        const { applyTierGraduations } = await import('../skills/autonomous/tier-graduation-applier.ts');
        const { skillOutcomeStore, registry, artifactStore, ledger, profile } = this.skillTierPromoterDeps;

        // Gather outcome rows across every persona.
        const rows: import('../db/skill-outcome-store.ts').SkillOutcomeRecord[] = [];
        for (const persona of registry.listAgents()) {
          rows.push(...skillOutcomeStore.listForPersona(persona.id));
        }

        if (rows.length > 0) {
          // Read current tier per distinct skillId from disk. Cache reads
          // within the cycle so the same skill isn't re-read N times when
          // it appears for multiple personas / task signatures.
          const distinctSkillIds = new Set(rows.map((r) => r.skillId));
          const currentTierBySkill = new Map<string, import('../core/confidence-tier.ts').ConfidenceTier>();
          for (const skillId of distinctSkillIds) {
            try {
              const record = await artifactStore.read(skillId);
              currentTierBySkill.set(skillId, record.frontmatter.confidence_tier);
            } catch {
              /* skill missing on disk — skip; decision module ignores rows without a tier */
            }
          }

          const decisions = decideTierGraduations({
            rows,
            currentTierBySkill,
            cooldownState: this.tierGraduationCooldown,
            currentRun: this.tierGraduationRunCount,
          });

          if (decisions.length > 0) {
            const result = await applyTierGraduations(decisions, {
              artifactStore,
              ledger,
              profile,
            });
            // Update cooldown only for decisions that actually applied.
            for (const d of result.applied) {
              this.tierGraduationCooldown.set(d.skillId, this.tierGraduationRunCount);
            }
          }
        }
      } catch {
        /* Tier graduation is observational — never disrupts sleep cycle */
      }
    }

    // Phase-10: autonomous skill creator hook. Two-step flow per cycle:
    //   1. Feed creator windows from SkillOutcomeStore (persona-keyed samples)
    //   2. Iterate unique (persona, taskSig) pairs and call tryDraftFor —
    //      the creator's own qualification gates (window qualifies, no
    //      existing skill, cooldown elapsed) decide whether a draft fires.
    //
    // The feeder is idempotent on identical store state because samples
    // carry deterministic taskIds, but the creator's `observe()` doesn't
    // dedupe. In production this is acceptable because the cycle interval
    // is hours-to-days and outcome growth between cycles dominates the
    // re-feed cost. A future optimisation could track a "high water mark"
    // ts so the feeder only emits new samples.
    // Hybrid skill redesign — bridge: simple-layer skill that has accumulated
    // ≥15 trials and ≥0.8 success rate gets promoted into the heavy SKILL.md
    // schema. One-way only; the simple file stays in place. Best-effort.
    if (this.simpleSkillPromoterDeps) {
      try {
        const { runSimpleSkillPromoter } = await import('../skills/simple/promoter.ts');
        const result = await runSimpleSkillPromoter(this.simpleSkillPromoterDeps);
        if (result.promoted.length > 0) {
          this.bus?.emit?.('skill:graduated_from_simple', {
            cycleId,
            promoted: result.promoted.map((p) => ({
              name: p.skillName,
              heavySkillId: p.heavySkillId,
              agentId: p.agentId,
              trials: p.trials,
              successRate: p.successRate,
            })),
          });
        }
      } catch {
        /* Simple-skill bridge is observational — never disrupts sleep cycle */
      }
    }

    if (this.autonomousCreatorDeps) {
      try {
        const { feedSkillOutcomesToCreator } = await import('../orchestrator/agents/skill-outcome-feeder.ts');
        const { creator, skillOutcomeStore, registry } = this.autonomousCreatorDeps;
        feedSkillOutcomesToCreator(creator, skillOutcomeStore, registry);
        // Enumerate unique (persona, taskSig) pairs and try each. Best-effort
        // per-pair: a failing tryDraftFor for one pair must not block others.
        const seen = new Set<string>();
        for (const persona of registry.listAgents()) {
          let rows: ReturnType<typeof skillOutcomeStore.listForPersona>;
          try {
            rows = skillOutcomeStore.listForPersona(persona.id);
          } catch {
            continue;
          }
          for (const row of rows) {
            const key = `${row.personaId}::${row.taskSignature}`;
            if (seen.has(key)) continue;
            seen.add(key);
            try {
              await creator.tryDraftFor(row.taskSignature, row.personaId);
            } catch {
              /* Per-pair best-effort — never disrupts other pairs */
            }
          }
        }
      } catch {
        /* Creator hook is observational — never disrupts sleep cycle */
      }
    }

    // Economy OS: Cost pattern mining (E2.4 → Sleep Cycle integration)
    let costPatternsFound = 0;
    if (this.costLedger) {
      const miner = new CostPatternMiner(this.costLedger);
      const costPatterns = miner.extract();
      costPatternsFound = costPatterns.length;

      for (const cp of costPatterns) {
        // Convert CostPattern to ExtractedPattern for persistence + rule generation
        const extracted: ExtractedPattern = {
          id: cp.id,
          type: cp.type === 'cost-anti-pattern' ? 'anti-pattern' : 'success-pattern',
          description: cp.description,
          frequency: cp.observationCount,
          confidence: cp.confidence,
          taskTypeSignature: cp.taskTypeSignature,
          approach: cp.engineId,
          comparedApproach: cp.comparedEngineId,
          sourceTraceIds: [],
          createdAt: cp.detectedAt,
          decayWeight: 1.0,
        };

        if (extracted.confidence >= MIN_PATTERN_CONFIDENCE) {
          this.patternStore.insert(extracted);

          // Generate prefer-model rules from cost patterns — opt-in only.
          if (this.costRuleGeneration && this.ruleStore) {
            const rule = generateRule(extracted);
            if (rule) {
              this.ruleStore.insert(rule);
              rulesGenerated++;
            }
          }
        }

        this.bus?.emit('economy:cost_pattern_detected', {
          patternId: cp.id,
          type: cp.type,
          engineId: cp.engineId,
          taskType: cp.taskTypeSignature,
        });
      }
    }

    // Economy OS: Market phase evaluation (E3 → Sleep Cycle integration)
    let marketPhaseEvaluated = false;
    if (this.marketScheduler && this.costLedger) {
      const entries = this.costLedger.queryByTimeRange(0, Date.now());
      const engineIds = new Set(entries.map((e) => e.engineId));
      // Compute per-engine entry counts
      const perEngine = new Map<string, number>();
      for (const entry of entries) {
        perEngine.set(entry.engineId, (perEngine.get(entry.engineId) ?? 0) + 1);
      }
      const minTasksPerEngine = perEngine.size > 0 ? Math.min(...perEngine.values()) : 0;
      // Phase-8: pull real auction stats from the scheduler's family-stats
      // tracker instead of the pre-Phase-8 hardcoded zeros. `dominantWinRate`,
      // `auctionsByFamily`, and `dominantWinRateByFamily` are now populated
      // from the live tracker so `evaluateMarketPhase` can apply the H6
      // stratified regression rule meaningfully.
      const family = this.marketScheduler.getFamilyStats();
      this.marketScheduler.evaluatePhase({
        activeEngines: engineIds.size,
        minTasksPerEngine,
        totalTraces: entries.length,
        auctionCount: family.auctionCount > 0 ? family.auctionCount : this.marketScheduler.getPhase().auctionCount,
        trustedRemotePeers: 0,
        minRemotePeerTasks: 0,
        distinctEnginesWithBids: 0,
        minSettledBidsPerEngine: 0,
        dominantWinRate: family.dominantWinRate,
        dominantWinRateByFamily: family.dominantWinRateByFamily,
        auctionsByFamily: family.auctionsByFamily,
      });
      marketPhaseEvaluated = true;
    }

    // Apply decay to existing patterns
    const decayedCount = this.applyDecay();

    // M4.5 — promote eligible patterns to commonsense rules.
    // Walk-forward backtest + Wilson 0.95 + matcher gates (in promotion.ts).
    // Idempotent: same pattern → same rule id (registry uses INSERT OR REPLACE).
    // Count surfaces in SleepCycleResult.commonsensePromoted; bus event
    // payload extension is deferred (would require event-registry change).
    let commonsensePromoted = 0;
    if (this.commonsenseRegistry && newPatterns.length > 0) {
      const results = promoteAllPatterns(newPatterns, {
        registry: this.commonsenseRegistry,
        traces,
      });
      commonsensePromoted = results.filter((r) => r.promoted).length;
    }

    // Capability-First Phase D — promote statistically proven capabilities
    // onto stable agents from persisted traces. This is intentionally in the
    // offline sleep-cycle path, not the online core loop: promotion is a
    // deterministic governance decision based on repeated outcomes (A3/A7).
    let capabilitiesPromoted = 0;
    if (this.agentRegistry) {
      const result = promoteCapabilityClaims(traces, {
        agentRegistry: this.agentRegistry,
        bus: this.bus,
      });
      capabilitiesPromoted = result.promotedCount;
    }

    // Capability-First Phase 5 — propose persistent custom agents from
    // repeated task-scoped synthetic successes. This writes pending records
    // only; it never activates an agent or mutates the live registry.
    let agentProposalsCreated = 0;
    if (this.agentProposalStore) {
      const result = minePersistentAgentProposals(traces);
      for (const proposal of result.proposals) {
        const write = this.agentProposalStore.upsertPending(proposal);
        if (!write.created) continue;
        agentProposalsCreated++;
        this.bus?.emit('evolution:agentProposalCreated', {
          proposalId: proposal.id,
          suggestedAgentId: proposal.suggestedAgentId,
          taskTypeSignature: proposal.taskTypeSignature,
          unmetCapabilityIds: proposal.unmetCapabilityIds,
          evidenceTraceIds: proposal.evidenceTraceIds,
          wilsonLowerBound: proposal.wilsonLowerBound,
        });
      }
    }

    this.patternStore.recordCycleComplete(cycleId, traces.length, newPatterns.length);

    this.bus?.emit('sleep:cycleComplete', {
      cycleId,
      patternsFound: newPatterns.length,
      rulesGenerated,
      skillsCreated,
      rulesPromoted,
      capabilitiesPromoted,
      agentProposalsCreated,
    });

    // Thinking readiness gate — evaluate A/B measurement readiness.
    // Pure observational gate: queries thinking-mode stats from TraceStore
    // and reports whether adaptive thinking selection should be unblocked.
    // Design: docs/design/extensible-thinking-system-design.md §9.
    let thinkingReadinessVerdict:
      | import('../orchestrator/thinking/thinking-readiness-gate.ts').ThinkingReadinessVerdict
      | undefined;
    try {
      const thinkingStats = this.traceStore.getSuccessRateByThinkingMode();
      if (thinkingStats.length > 0) {
        const { evaluateThinkingReadiness } = await import('../orchestrator/thinking/thinking-readiness-gate.ts');
        thinkingReadinessVerdict = evaluateThinkingReadiness(thinkingStats);
        const totalTraces = thinkingStats.reduce((acc, s) => acc + s.total, 0);
        this.bus?.emit('thinking:readiness-evaluated', {
          status: thinkingReadinessVerdict.status,
          ...(thinkingReadinessVerdict.status === 'blocked' ? { reason: thinkingReadinessVerdict.reason } : {}),
          ...(thinkingReadinessVerdict.status === 'ready'
            ? {
                bestMode: thinkingReadinessVerdict.bestMode,
                successRateDelta: thinkingReadinessVerdict.successRateDelta,
              }
            : {}),
          totalTraces,
        });
      }
    } catch {
      // Thinking readiness gate is non-critical — swallow errors to avoid disrupting sleep cycle
    }

    // T5 (Yinyan per-task-type thinking calibration). Runs after the
    // global readiness gate. Pulls per-(taskType, mode) success rates,
    // proposes budget-table updates, applies monotonicity guard, writes
    // via ParameterStore.set() with `sleep-cycle-t5` owner attribution.
    // Best-effort like the readiness gate — calibrator failures must not
    // disrupt the rest of the sleep cycle.
    if (this.parameterStore) {
      try {
        const perTypeStats = this.traceStore.getSuccessRateByThinkingModePerTaskType();
        if (perTypeStats.length > 0) {
          const { promoteThinkingBudgetTable } = await import('./thinking-budget-promotion.ts');
          const { PROFILE_DEFINITIONS } = await import('../orchestrator/thinking/thinking-compiler.ts');
          // Build a flat mode → baseBudget map so the calibrator does not
          // need to know about ThinkingProfileId. Includes the (none) bucket
          // mapping to 0 so the per-type readiness gate's baseline mode
          // resolves cleanly.
          const profileBudgets: Record<string, number> = { '(none)': 0, disabled: 0 };
          for (const profile of Object.values(PROFILE_DEFINITIONS)) {
            const cfg = profile.thinking;
            if (cfg.type === 'adaptive') {
              const key = `adaptive:${cfg.effort}`;
              profileBudgets[key] = profile.baseBudget;
            }
          }
          const result = promoteThinkingBudgetTable({
            stats: perTypeStats,
            traces,
            parameterStore: this.parameterStore,
            profileBudgets,
          });
          this.bus?.emit('thinking:budget-table-calibrated', {
            applied: result.applied,
            promotedCount: result.decisions.filter((d) => d.kind === 'promoted').length,
            rejectedCount: result.decisions.filter((d) => d.kind === 'rejected').length,
          });
        }
      } catch {
        // T5 calibrator failure must not abort the sleep cycle.
      }
    }

    // Comprehension mining (B1 engine-fit + label-drift, B2 stage-agreement,
    // B3 divergence attribution). Best-effort: a failure here MUST NOT
    // disrupt the cycle because A7 (prediction error as learning) is a
    // feedback substrate, not a dependency for decomposition/planning.
    // The mining step reads from ComprehensionStore + Calibrator only —
    // no mutation — and emits a single bus event that dashboards tail.
    if (this.comprehensionStore && this.comprehensionCalibrator) {
      try {
        const result = mineComprehension({
          store: this.comprehensionStore,
          calibrator: this.comprehensionCalibrator,
        });
        this.bus?.emit('comprehension:mining_completed', {
          cycleId,
          minedAt: result.minedAt,
          windowSinceMs: result.windowSinceMs,
          rowsScanned: result.rowsScanned,
          insights: result.insights,
        });
      } catch {
        /* Comprehension mining is best-effort — never disrupts sleep cycle */
      }
    }

    // PH5.9: Export high-quality patterns for cross-instance sharing
    if (this.knowledgeExchange && newPatterns.length > 0) {
      this.knowledgeExchange.exportFromStore();
    }

    // Wave 2.3: update the termination sentinel. A cycle is "productive"
    // when it generates at least one observable signal for downstream
    // consumers. Rule definition (matching the productivity signals the
    // sleep cycle can actually emit):
    //   - new patterns stored, OR
    //   - rules generated / promoted / retired, OR
    //   - skills created, OR
    //   - cost patterns found
    // Retirement counts because pruning a chronically-ineffective rule
    // materially changes the rule-store state and routing behavior
    // downstream — same "measurable change" criterion as promotion.
    // Decay moves alone don't count — decay is internal housekeeping.
    const productive =
      newPatterns.length > 0 ||
      rulesGenerated > 0 ||
      rulesPromoted > 0 ||
      rulesRetired > 0 ||
      skillsCreated > 0 ||
      costPatternsFound > 0 ||
      commonsensePromoted > 0 ||
      capabilitiesPromoted > 0 ||
      agentProposalsCreated > 0;
    if (productive) {
      this.consecutiveNoopCycles = 0;
    } else {
      this.consecutiveNoopCycles++;
    }
    this.lastObservedTraceCount = stats.traceCount;

    // Phase C2: rebuild knowledge-index catalog. Best-effort — failures here
    // are observability noise, never a sleep-cycle abort. See RFC §6.
    if (this.knowledgeIndexWorkspace) {
      try {
        const { rebuildKnowledgeIndex } = await import('../orchestrator/knowledge-index/builder.ts');
        const result = rebuildKnowledgeIndex(this.knowledgeIndexWorkspace);
        this.bus?.emit('sleep_cycle:knowledge_index_rebuilt', {
          cycleId,
          modules: result.index.modules.length,
          path: result.path,
        });
      } catch (err) {
        this.bus?.emit('sleep_cycle:knowledge_index_failed', {
          cycleId,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      cycleId,
      patterns: newPatterns,
      tracesAnalyzed: traces.length,
      antiPatterns: newPatterns.filter((p) => p.type === 'anti-pattern').length,
      successPatterns: newPatterns.filter((p) => p.type === 'success-pattern').length,
      decayedPatterns: decayedCount,
      rulesPromoted,
      commonsensePromoted,
      capabilitiesPromoted,
      agentProposalsCreated,
      costPatternsFound,
      marketPhaseEvaluated,
      thinkingReadinessVerdict,
    };
  }

  // ── Pattern extraction ───────────────────────────────────────────────

  private extractAntiPatterns(taskSig: string, traces: ExecutionTrace[]): ExtractedPattern[] {
    const patterns: ExtractedPattern[] = [];

    // Group by approach
    const byApproach = this.groupByApproach(traces);

    for (const [approach, approachTraces] of byApproach) {
      const total = approachTraces.length;
      if (total < this.config.patternMinFrequency) continue;

      // Check minimum distinct sessions
      const distinctSessions = new Set(approachTraces.map((t) => t.sessionId ?? t.taskId));
      if (distinctSessions.size < 3) continue;

      const failures = approachTraces.filter((t) => t.outcome === 'failure' || t.outcome === 'timeout').length;
      const failRate = failures / total;

      // Raw threshold: ≥80%
      if (failRate < 0.8) continue;

      // Statistical significance: Wilson LB ≥ 0.6
      const wilsonLB = wilsonLowerBound(failures, total);
      if (wilsonLB < this.config.patternMinConfidence) continue;

      // PH3.3: Capture routing level + model for proportional escalation and multi-condition rules
      const failingTraces = approachTraces.filter((t) => t.outcome === 'failure');
      const avgRoutingLevel =
        failingTraces.length > 0
          ? Math.round(failingTraces.reduce((s, t) => s + t.routingLevel, 0) / failingTraces.length)
          : 1;
      const modelCounts = new Map<string, number>();
      for (const t of failingTraces) {
        modelCounts.set(t.modelUsed, (modelCounts.get(t.modelUsed) ?? 0) + 1);
      }
      const dominantModel = [...modelCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];

      patterns.push({
        id: `ap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        type: 'anti-pattern',
        description: `Approach "${approach}" fails ${(failRate * 100).toFixed(0)}% of the time on task type "${taskSig}"`,
        frequency: total,
        confidence: wilsonLB,
        taskTypeSignature: taskSig,
        approach,
        sourceTraceIds: approachTraces.map((t) => t.id),
        createdAt: Date.now(),
        decayWeight: 1.0,
        routingLevel: avgRoutingLevel,
        modelPattern: dominantModel,
      });
    }

    return patterns;
  }

  private extractSuccessPatterns(taskSig: string, traces: ExecutionTrace[]): ExtractedPattern[] {
    const patterns: ExtractedPattern[] = [];

    // Group by approach, compute average quality
    const byApproach = this.groupByApproach(traces);
    const approachStats: Array<{
      approach: string;
      avgQuality: number;
      count: number;
      traces: ExecutionTrace[];
    }> = [];

    for (const [approach, approachTraces] of byApproach) {
      if (approachTraces.length < this.config.patternMinFrequency) continue;

      const qualityTraces = approachTraces.filter((t) => t.qualityScore);
      if (qualityTraces.length === 0) continue;

      const avgQuality =
        qualityTraces.reduce((sum, t) => sum + (t.qualityScore?.composite ?? 0), 0) / qualityTraces.length;

      approachStats.push({ approach, avgQuality, count: qualityTraces.length, traces: approachTraces });
    }

    // Compare all pairs: A beats B by ≥25% composite
    for (let i = 0; i < approachStats.length; i++) {
      for (let j = i + 1; j < approachStats.length; j++) {
        const a = approachStats[i]!;
        const b = approachStats[j]!;
        const delta = a.avgQuality - b.avgQuality;
        const absDelta = Math.abs(delta);

        if (absDelta < 0.25) continue;

        const winner = delta > 0 ? a : b;
        const loser = delta > 0 ? b : a;

        // Check minimum sessions
        const winnerSessions = new Set(winner.traces.map((t) => t.sessionId ?? t.taskId));
        if (winnerSessions.size < 3) continue;

        // PH3.3: Real pairwise Wilson LB — compare individual trace pairs
        let actualWins = 0;
        const winnerTraces = winner.traces.filter((t) => t.qualityScore?.composite != null);
        const loserTraces = loser.traces.filter((t) => t.qualityScore?.composite != null);
        for (const w of winnerTraces) {
          for (const l of loserTraces) {
            if ((w.qualityScore?.composite ?? 0) > (l.qualityScore?.composite ?? 0)) actualWins++;
          }
        }
        const totalPairs = winnerTraces.length * loserTraces.length;
        if (totalPairs === 0) continue;
        const wilsonLB = wilsonLowerBound(actualWins, totalPairs);
        if (wilsonLB < 0.15) continue;

        patterns.push({
          id: `sp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          type: 'success-pattern',
          description: `Approach "${winner.approach}" outperforms "${loser.approach}" by ${(absDelta * 100).toFixed(0)}% on task type "${taskSig}"`,
          frequency: winner.count + loser.count,
          confidence: wilsonLB,
          taskTypeSignature: taskSig,
          approach: winner.approach,
          comparedApproach: loser.approach,
          qualityDelta: absDelta,
          sourceTraceIds: [...winner.traces.map((t) => t.id), ...loser.traces.map((t) => t.id)],
          createdAt: Date.now(),
          decayWeight: 1.0,
        });
      }
    }

    return patterns;
  }

  // ── Decay ────────────────────────────────────────────────────────────

  private applyDecay(): number {
    const existingPatterns = this.patternStore.findActive(0.01);
    let decayedCount = 0;

    const halfLife = this.config.decayHalfLifeSessions;
    const activeFn = getActiveDecayFunction(this.decayExperiment);

    // Track surviving pattern counts for both functions this cycle (ratio = surviving/total)
    let expSurviving = 0,
      plSurviving = 0,
      scoreCount = 0;

    for (const pattern of existingPatterns) {
      const ageMs = Date.now() - pattern.createdAt;
      const ageCycles = ageMs / (this.config.intervalSessions * 60_000);

      // PH3.5: Compute both decay weights for experiment
      const expWeight = computeDecay('exponential', ageCycles, halfLife);
      const plWeight = computeDecay('power-law', ageCycles, halfLife);

      // Use the active function's weight
      const newWeight = activeFn === 'exponential' ? expWeight : plWeight;

      // Track per-cycle survival ratio (surviving/total, not cumulative confidence)
      if (expWeight > 0.1) expSurviving++;
      if (plWeight > 0.1) plSurviving++;
      scoreCount++;

      if (Math.abs(newWeight - pattern.decayWeight) > 0.01) {
        this.patternStore.updateDecayWeight(pattern.id, newWeight);
        decayedCount++;
      }
    }

    // Update experiment with this cycle's per-cycle survival ratio
    if (scoreCount > 0 && !this.decayExperiment.locked) {
      this.decayExperiment = recordCycleScore(
        this.decayExperiment,
        expSurviving / scoreCount,
        plSurviving / scoreCount,
      );
    }

    return decayedCount;
  }

  // ── Helpers ──────────────────────────────────────────────────────────

  private groupByTaskType(traces: ExecutionTrace[]): Map<string, ExecutionTrace[]> {
    const groups = new Map<string, ExecutionTrace[]>();
    for (const trace of traces) {
      const sig = trace.taskTypeSignature ?? 'unknown';
      const group = groups.get(sig);
      if (group) {
        group.push(trace);
      } else {
        groups.set(sig, [trace]);
      }
    }
    return groups;
  }

  private groupByApproach(traces: ExecutionTrace[]): Map<string, ExecutionTrace[]> {
    return clusterByApproach(traces, (trace) => trace.approach || NO_APPROACH);
  }

  /**
   * PH3.5: Query traces using a time window based on recent sleep cycle timestamps.
   * Falls back to count-bounded query if no cycles have run yet.
   */
  private queryTracesTimeWindowed(): ExecutionTrace[] {
    const cycleTimestamps = this.patternStore.getRecentCycleTimestamps(5);

    if (cycleTimestamps.length === 0) {
      // No cycles yet — fall back to count-bounded
      return this.traceStore.findRecent(10000);
    }

    // Use the oldest of the last 5 cycle starts as the window start
    const oldestCycleStart = cycleTimestamps[cycleTimestamps.length - 1]!;
    return this.traceStore.findByTimeRange(oldestCycleStart, Date.now());
  }

  /** PH3.7: Track consecutive ineffective cycles for a rule. Returns new count. */
  private trackIneffectiveCycle(ruleId: string): number {
    const current = this.ineffectiveCycles.get(ruleId) ?? 0;
    const next = current + 1;
    this.ineffectiveCycles.set(ruleId, next);
    return next;
  }

  /** PH3.7: Reset ineffective cycle counter when a rule becomes effective again. */
  private resetIneffectiveCycle(ruleId: string): void {
    this.ineffectiveCycles.delete(ruleId);
  }

  /**
   * Backtest probation rules — promote passing rules, retire failing ones.
   * Skips rules in the excludeIds set (newly created this cycle).
   */
  private async backtestProbationRules(excludeIds: Set<string>): Promise<number> {
    if (!this.ruleStore) return 0;

    const { backtestRule, backtestWorkerAssignment } = await import('../evolution/backtester.ts');
    const { checkSafetyInvariants } = await import('../evolution/safety-invariants.ts');
    const probationRules = this.ruleStore.findByStatus('probation').filter((r) => !excludeIds.has(r.id));

    let promoted = 0;
    for (const rule of probationRules) {
      if (rule.action === 'promote-capability') {
        this.ruleStore.retire(rule.id);
        this.bus?.emit('evolution:ruleRetired', {
          ruleId: rule.id,
          reason: PROMOTE_CAPABILITY_RULE_RETIRE_REASON,
        });
        continue;
      }

      const backtestTraces = this.getTracesForBacktest(rule);
      if (backtestTraces.length < 5) continue;

      // Route to appropriate backtest: worker assignment uses quality comparison, others use failure prevention
      const result =
        rule.action === 'assign-worker'
          ? backtestWorkerAssignment(rule, backtestTraces)
          : backtestRule(rule, backtestTraces);
      this.ruleStore.updateEffectiveness(rule.id, result.effectiveness);

      if (result.pass) {
        const safety = checkSafetyInvariants(rule);
        if (safety.safe) {
          this.ruleStore.activate(rule.id);
          promoted++;
          this.bus?.emit('evolution:rulePromoted', {
            ruleId: rule.id,
            taskSig: rule.condition.filePattern ?? '*',
          });
        }
      } else {
        this.ruleStore.retire(rule.id);
        this.bus?.emit('evolution:ruleRetired', {
          ruleId: rule.id,
          reason: `Failed backtest (effectiveness: ${result.effectiveness.toFixed(2)})`,
        });
      }
    }
    return promoted;
  }

  /** Get traces relevant for backtesting a rule, filtered by rule conditions. */
  private getTracesForBacktest(rule: EvolutionaryRule): ExecutionTrace[] {
    const allTraces = this.traceStore.findRecent(1000);
    const condition = rule.condition;

    // No filtering conditions → use all traces
    if (!condition.filePattern && !condition.oracleName && !condition.modelPattern) {
      return allTraces;
    }

    const filtered = allTraces.filter((trace) => {
      if (condition.filePattern) {
        const pattern = condition.filePattern;
        const matches = trace.affectedFiles.some((f) => simpleGlobMatch(pattern, f));
        if (!matches) return false;
      }
      if (condition.oracleName) {
        if (!Object.keys(trace.oracleVerdicts).includes(condition.oracleName)) return false;
      }
      if (condition.modelPattern) {
        if (!trace.modelUsed.includes(condition.modelPattern)) return false;
      }
      return true;
    });

    // If filtering leaves too few traces, fall back to all
    return filtered.length >= 5 ? filtered : allTraces;
  }

  /**
   * PH4.5: Extract worker performance patterns.
   * Groups traces by (taskTypeSignature, worker_id) and compares
   * Wilson LB/UB quality across workers for the same task type.
   */
  private extractWorkerPerformancePatterns(traces: ExecutionTrace[]): ExtractedPattern[] {
    const patterns: ExtractedPattern[] = [];

    // Group by task type → worker → traces
    const byTaskType = new Map<string, Map<string, ExecutionTrace[]>>();
    for (const trace of traces) {
      const sig = trace.taskTypeSignature ?? 'unknown';
      const wid = trace.workerId;
      if (!wid) continue;

      if (!byTaskType.has(sig)) byTaskType.set(sig, new Map());
      const byWorker = byTaskType.get(sig)!;
      if (!byWorker.has(wid)) byWorker.set(wid, []);
      byWorker.get(wid)?.push(trace);
    }

    for (const [taskSig, byWorker] of byTaskType) {
      // Need at least 2 workers to compare
      if (byWorker.size < 2) continue;

      // Compute per-worker quality stats
      const workerStats: Array<{
        workerId: string;
        avgQuality: number;
        successRate: number;
        count: number;
        traceIds: string[];
      }> = [];

      for (const [workerId, workerTraces] of byWorker) {
        if (workerTraces.length < this.config.patternMinFrequency) continue;

        const qualityTraces = workerTraces.filter((t) => t.qualityScore?.composite != null);
        const avgQuality =
          qualityTraces.length > 0
            ? qualityTraces.reduce((s, t) => s + (t.qualityScore?.composite ?? 0), 0) / qualityTraces.length
            : 0;
        const successRate = workerTraces.filter((t) => t.outcome === 'success').length / workerTraces.length;

        workerStats.push({
          workerId,
          avgQuality,
          successRate,
          count: workerTraces.length,
          traceIds: workerTraces.map((t) => t.id),
        });
      }

      if (workerStats.length < 2) continue;

      // Sort by avgQuality descending
      workerStats.sort((a, b) => b.avgQuality - a.avgQuality);

      // Compare best vs rest: generate pattern if delta >= 0.15
      const best = workerStats[0]!;
      for (let i = 1; i < workerStats.length; i++) {
        const other = workerStats[i]!;
        const delta = best.avgQuality - other.avgQuality;
        if (delta < 0.15) continue;

        // Wilson LB significance: pairwise comparison (best wins / total comparisons)
        const pairwiseWins = Math.round(best.successRate * best.count);
        const pairwiseTotal = best.count + other.count;
        if (pairwiseTotal === 0) continue;
        const wilsonLB = wilsonLowerBound(pairwiseWins, pairwiseTotal);
        if (wilsonLB < 0.15) continue;

        patterns.push({
          id: `wp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          type: 'worker-performance',
          description: `Worker "${best.workerId}" outperforms "${other.workerId}" by ${(delta * 100).toFixed(0)}% quality on task type "${taskSig}"`,
          frequency: best.count + other.count,
          confidence: wilsonLB,
          taskTypeSignature: taskSig,
          approach: best.workerId,
          comparedApproach: other.workerId,
          qualityDelta: delta,
          sourceTraceIds: [...best.traceIds, ...other.traceIds],
          createdAt: Date.now(),
          decayWeight: 1.0,
          workerId: best.workerId,
          comparedWorkerId: other.workerId,
        });
      }
    }

    return patterns;
  }

  private gatherStats(): DataGateStats {
    return {
      traceCount: this.traceStore.count(),
      distinctTaskTypes: this.traceStore.countDistinctTaskTypes(),
      patternsExtracted: this.patternStore.count(),
      activeSkills: this.skillManager?.countActive() ?? 0,
      sleepCyclesRun: this.patternStore.countCycleRuns(),
      activeWorkers: this.workerStore?.countActive() ?? 0,
      workerTraceDiversity: this.workerStore?.countDistinctWorkerIds() ?? 0,
      thinkingTraceCount: this.traceStore.countWithThinking(),
      thinkingDistinctTaskTypes: this.traceStore.countDistinctThinkingTaskTypes(),
    };
  }

  private getThresholds(): DataGateThresholds {
    return {
      sleep_cycle_min_traces: this.config.minTracesForAnalysis,
      sleep_cycle_min_task_types: 5,
      skill_min_patterns: 1,
      skill_min_sleep_cycles: 1,
      evolution_min_traces: 200,
      evolution_min_active_skills: 1,
      evolution_min_sleep_cycles: 3,
      fleet_min_active_workers: 2,
      fleet_min_worker_trace_diversity: 2,
      thinking_calibration_min_traces: 50,
      thinking_uncertainty_min_traces: 30,
      thinking_uncertainty_min_task_types: 3,
    };
  }

  /**
   * Extract unique affected files from traces that sourced a pattern.
   */
  private extractAffectedFilesFromPattern(pattern: ExtractedPattern, allTraces: ExecutionTrace[]): string[] {
    const traceIdSet = new Set(pattern.sourceTraceIds);
    const files = new Set<string>();
    for (const trace of allTraces) {
      if (traceIdSet.has(trace.id)) {
        for (const f of trace.affectedFiles) files.add(f);
      }
    }
    return [...files];
  }

  /**
   * Estimate risk score for a pattern from its source traces.
   * Uses average risk_score from traces, falls back to routing-level proxy.
   */
  private estimatePatternRisk(pattern: ExtractedPattern, allTraces: ExecutionTrace[]): number {
    const traceIdSet = new Set(pattern.sourceTraceIds);
    const risks: number[] = [];
    for (const trace of allTraces) {
      if (traceIdSet.has(trace.id)) {
        if (trace.riskScore != null) {
          risks.push(trace.riskScore);
        } else {
          // Proxy: routing level / 3
          risks.push(trace.routingLevel / 3);
        }
      }
    }
    if (risks.length === 0) return 0.2;
    return risks.reduce((a, b) => a + b, 0) / risks.length;
  }
}
