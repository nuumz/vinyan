/**
 * Config Schema — Zod schema for vinyan.json matching TDD §2.
 *
 * Core config: version + oracles.
 * Optional sections: orchestrator (routing/isolation/evolution/escalation),
 * fleet (worker governance), network (multi-instance coordination).
 */
import { z } from 'zod/v4';
import { EconomyConfigSchema } from '../economy/economy-config.ts';
import { HMSConfigSchema } from '../hms/hms-config.ts';

const OracleConfigSchema = z.object({
  enabled: z.boolean().default(true),
  languages: z.array(z.string()).optional(),
  command: z.string().optional(),
  timeout_ms: z.number().positive().optional(),
  /** Trust tier — determines confidence range and conflict resolution priority. */
  tier: z.enum(['deterministic', 'heuristic', 'pragmatic', 'probabilistic', 'speculative']).default('deterministic'),
  /** Behavior on timeout: 'block' = fail-closed, 'warn' = skip oracle and continue. */
  timeout_behavior: z.enum(['block', 'warn']).default('block'),
});

// ─── Orchestrator schemas (routing, isolation, evolution, escalation) ─

/** 4-level routing thresholds — Phase 1 Orchestrator (→ TDD §16). */
const LatencyBudgetsSchema = z
  .object({
    l0: z.number().positive().default(100),
    l1: z.number().positive().default(2000),
    l2: z.number().positive().default(10000),
    l3: z.number().positive().default(60000),
  })
  .refine((data) => data.l0 < data.l1 && data.l1 < data.l2 && data.l2 < data.l3, {
    message: 'Latency budgets must be strictly ordered: l0 < l1 < l2 < l3',
  });

const RoutingConfigSchema = z
  .object({
    l0_max_risk: z.number().min(0).max(1).default(0.2),
    l1_max_risk: z.number().min(0).max(1).default(0.4),
    l2_max_risk: z.number().min(0).max(1).default(0.7),
    l0_l1_model: z.string().default('claude-haiku'),
    l2_model: z.string().default('claude-sonnet'),
    l3_model: z.string().default('claude-opus'),
    l1_budget_tokens: z.number().positive().default(10000),
    l2_budget_tokens: z.number().positive().default(50000),
    l3_budget_tokens: z.number().positive().default(100000),
    latency_budgets_ms: LatencyBudgetsSchema.default(() => defaults(LatencyBudgetsSchema)),
  })
  .refine((data) => data.l0_max_risk < data.l1_max_risk && data.l1_max_risk < data.l2_max_risk, {
    message: 'Risk thresholds must be strictly ordered: l0_max_risk < l1_max_risk < l2_max_risk',
  });

const IsolationConfigSchema = z.object({
  l0_max_risk: z.number().min(0).max(1).default(0.2),
  l1_max_risk: z.number().min(0).max(1).default(0.7),
  container_image: z.string().default('vinyan-sandbox:latest'),
  /** L2 container overlay strategy: 'tmpdir' = host-created temp dirs, 'docker-tmpfs' = in-container tmpfs */
  overlay_strategy: z.enum(['tmpdir', 'docker-tmpfs']).default('tmpdir'),
  /** Shadow validation budget in ms (async, separate from L3 online 60s budget) */
  shadow_budget_ms: z.number().positive().default(300_000),
  /** Max PHE workers for shadow validation (0 = no PHE, just test suite) */
  shadow_phe_max_workers: z.number().min(0).max(5).default(2),
});

const EvolutionConfigSchema = z.object({
  enabled: z.boolean().default(true),
  sleep_cycle_interval_sessions: z.number().positive().default(20),
  probation_sessions: z.number().positive().default(10),
  min_effectiveness: z.number().min(0).max(1).default(0.7),
  /** Data gate: minimum traces before Sleep Cycle activates */
  sleep_cycle_min_traces: z.number().positive().default(100),
  /** Data gate: minimum distinct task types for Sleep Cycle */
  sleep_cycle_min_task_types: z.number().positive().default(5),
  /** Data gate: minimum traces before Evolution Engine activates */
  evolution_min_traces: z.number().positive().default(200),
  /** Data gate: minimum active skills before Evolution Engine activates */
  evolution_min_active_skills: z.number().positive().default(1),
  /** Data gate: minimum completed sleep cycles before Evolution Engine activates */
  evolution_min_sleep_cycles: z.number().positive().default(3),
});

const EscalationConfigSchema = z.object({
  max_retries_before_human: z.number().positive().default(3),
  risk_threshold_for_notification: z.number().min(0).max(1).default(0.8),
  channel: z.enum(['matrix', 'slack', 'stdout']).default('stdout'),
});

// ─── ForwardPredictor schema ────────────────────────────────────────

const ForwardPredictorConfigSchema = z.object({
  enabled: z.boolean().default(true),
  tiers: z
    .object({
      statistical: z
        .object({
          min_traces: z.number().positive().default(100),
        })
        .default(() => ({ min_traces: 100 })),
      causal: z
        .object({
          min_traces: z.number().positive().default(100),
          min_edges: z.number().positive().default(50),
        })
        .default(() => ({ min_traces: 100, min_edges: 50 })),
    })
    .default(() => ({
      statistical: { min_traces: 100 },
      causal: { min_traces: 100, min_edges: 50 },
    })),
  budgets: z
    .object({
      prediction_timeout_ms: z.number().positive().default(3000),
      max_alternative_plans: z.number().positive().default(3),
    })
    .default(() => ({ prediction_timeout_ms: 3000, max_alternative_plans: 3 })),
  calibration: z
    .object({
      temporal_decay_half_life_days: z.number().positive().default(30),
      miscalibration_threshold: z.number().min(0).max(1).default(0.4),
      miscalibration_window: z.number().positive().default(20),
    })
    .default(() => ({
      temporal_decay_half_life_days: 30,
      miscalibration_threshold: 0.4,
      miscalibration_window: 20,
    })),
});

export type ForwardPredictorConfig = z.infer<typeof ForwardPredictorConfigSchema>;

// ─── Extensible Thinking schema ─────────────────────────────────────

const ExtensibleThinkingConfigSchema = z.object({
  enabled: z.boolean().default(true),
  modes: z
    .array(z.enum(['adaptive', 'counterfactual', 'multi-hypothesis', 'deliberative', 'debate']))
    .default(['adaptive']),
  /** Configurable 2D grid boundaries (no hardcoded magic numbers). */
  thresholds: z
    .object({
      riskBoundary: z.number().min(0).max(1).default(0.35),
      uncertaintyBoundary: z.number().min(0).max(1).default(0.5),
    })
    .default(() => ({ riskBoundary: 0.35, uncertaintyBoundary: 0.5 })),
  /** Data gate overrides for thinking feature activation. */
  data_gate_overrides: z
    .object({
      uncertainty_min_traces: z.number().positive().default(200),
      calibration_min_traces: z.number().positive().default(50),
    })
    .optional(),
  /** Audit sample rate for high-confidence tasks (default: 5%). */
  audit_sample_rate: z.number().min(0).max(1).default(0.05),
});

export type ExtensibleThinkingConfig = z.infer<typeof ExtensibleThinkingConfigSchema>;

// ─── Wave 1: Goal-Satisfaction Outer Loop ────────────────────────────

const GoalLoopConfigSchema = z.object({
  /** When enabled, executeTask re-runs until goal evaluator is satisfied or budget exhausted. */
  enabled: z.boolean().default(false),
  /** Max outer-loop iterations before honest escalation. */
  maxOuterIterations: z.number().int().min(1).max(10).default(3),
  /** Score threshold (0..1) for accepting a completed result as "goal met". */
  goalSatisfactionThreshold: z.number().min(0).max(1).default(0.75),
});

export type GoalLoopConfig = z.infer<typeof GoalLoopConfigSchema>;

// ─── Wave 3: Agent-Facing Memory API ─────────────────────────────────

const AgentMemoryConfigSchema = z.object({
  /** Default on — this is additive and has no behavioral risk. */
  enabled: z.boolean().default(true),
});

export type AgentMemoryConfig = z.infer<typeof AgentMemoryConfigSchema>;

// ─── C1: Critic — historical-adversary mode ─────────────────────────

const CriticConfigSchema = z.object({
  /**
   * C1: when true, the critic call site hydrates `CriticContext` with
   * `priorFailedApproaches` + `priorTraceSummary` from `agentMemory` so
   * the reviewer can pressure-test the proposal against past attempts.
   * Off by default. No-op when `agentMemory` is unwired or the task has
   * no signature. See `docs/design/knowledge-loop-rfc.md` §5.
   */
  historical_adversary_enabled: z.boolean().default(false),
});

export type CriticConfig = z.infer<typeof CriticConfigSchema>;

// ─── Wave 2: Replan Engine ───────────────────────────────────────────

const ReplanConfigSchema = z.object({
  /** Gated OFF by default. Requires goalLoop.enabled. */
  enabled: z.boolean().default(false),
  /** Max replan attempts before honest escalation. */
  maxReplans: z.number().int().min(1).max(5).default(2),
  /** Replan token spend cap as fraction of remaining task budget. */
  tokenSpendCapFraction: z.number().min(0).max(1).default(0.2),
  /** Trigram similarity upper bound vs prior failed approaches. */
  trigramSimilarityMax: z.number().min(0).max(1).default(0.85),
});

export type ReplanConfig = z.infer<typeof ReplanConfigSchema>;

// ─── Wave 4: Agent-Loop Goal-Driven Termination ─────────────────────

const AgentLoopGoalTerminationConfigSchema = z.object({
  /** Gated OFF by default. When on, orchestrator runs goal-check before accepting attempt_completion. */
  enabled: z.boolean().default(false),
  /** Max continuation turns per session before honest reject. */
  maxContinuations: z.number().int().min(1).max(5).default(2),
  /** Fraction of agent's negotiable budget pool reserved for continuations. */
  continuationBudgetFraction: z.number().min(0).max(1).default(0.25),
});

export type AgentLoopGoalTerminationConfig = z.infer<typeof AgentLoopGoalTerminationConfigSchema>;

// ─── Wave 5: Reactive Learning + Skill Hints ─────────────────────────

const ReactiveLearningConfigSchema = z.object({
  /** Gated OFF by default — writes probational rules to RuleStore. */
  enabled: z.boolean().default(false),
  /** Rolling window for failure cluster detection. */
  windowMs: z
    .number()
    .int()
    .min(60_000)
    .default(60 * 60 * 1000),
  /** Minimum same-signature failures in window to form a cluster. */
  minFailures: z.number().int().min(2).max(10).default(2),
});

export type ReactiveLearningConfig = z.infer<typeof ReactiveLearningConfigSchema>;

const SkillHintsConfigSchema = z.object({
  /** Default ON — additive, surfaces findSimilar skills in agent system prompts. */
  enabled: z.boolean().default(true),
  /** Top-k similar skills to inject per task. */
  topK: z.number().int().min(1).max(10).default(3),
});

export type SkillHintsConfig = z.infer<typeof SkillHintsConfigSchema>;

// ─── Wave 6: Workflow Registry ───────────────────────────────────────

const WorkflowRegistryConfigSchema = z.object({
  /** Default ON — the registry is metadata-only; active dispatch refactor is deferred. */
  enabled: z.boolean().default(true),
});

export type WorkflowRegistryConfig = z.infer<typeof WorkflowRegistryConfigSchema>;

// ─── A9 / T4: Degradation status tracker config ─────────────────────────

const DegradationConfigSchema = z.object({
  /** Operator visibility surface for `/api/v1/health/degradation`. Default ON (additive). */
  enabled: z.boolean().default(true),
  /** Auto-clear stale entries after this many milliseconds. 0 disables eviction. */
  entry_ttl_ms: z
    .number()
    .int()
    .min(0)
    .default(5 * 60 * 1000),
});

export type DegradationConfig = z.infer<typeof DegradationConfigSchema>;

// ─── A10 / T6: Goal-and-time grounding policy ───────────────────────────

const GoalGroundingConfigSchema = z.object({
  /** Run goal grounding at all. Default ON. */
  enabled: z.boolean().default(true),
  /** Risk score above which grounding always runs at any routing level. */
  high_risk_score: z.number().min(0).max(1).default(0.6),
  /** Tasks with budget at or above this duration always run grounding. */
  long_running_budget_ms: z.number().int().min(0).default(120_000),
  /** Wall-clock elapsed at which grounding fires regardless of budget. */
  elapsed_check_threshold_ms: z.number().int().min(0).default(30_000),
  /** Confidence floor applied when stale facts force a downgrade. */
  freshness_confidence_floor: z.number().min(0).max(1).default(0.35),
  /**
   * Token-Jaccard threshold below which the current goal is considered drifted
   * from the root intent. Lower values are stricter. 0 disables drift detection.
   */
  drift_similarity_threshold: z.number().min(0).max(1).default(0.5),
  /**
   * When true (Phase 5 default), drift severity escalates beyond
   * `request-clarification` to the new action vocabulary
   * (`re-ground-context`, `re-verify-evidence`, `ask-freshness-question`,
   * `abort-unsafe-drift`). When false, only the legacy three actions are
   * emitted, preserving pre-A10/T6 behavior.
   *
   * Defaults to true, matching `goal_grounding.extended_actions_enabled` in
   * the parameter registry and the runtime default in `goal-grounding.ts`.
   * It read `false` here, so A10 behaviour depended on whether an operator
   * happened to write a `goal_grounding:` config section at all: with the
   * section present the factory passed `false` through, without it the
   * runtime default `true` applied. Same build, two different governance
   * paths — which A3 does not allow.
   */
  extended_actions_enabled: z.boolean().default(true),
});

export type GoalGroundingConfig = z.infer<typeof GoalGroundingConfigSchema>;

const OrchestratorConfigSchema = z.object({
  routing: RoutingConfigSchema.default(() => defaults(RoutingConfigSchema)),
  isolation: IsolationConfigSchema.default(() => defaults(IsolationConfigSchema)),
  evolution: EvolutionConfigSchema.default(() => defaults(EvolutionConfigSchema)),
  escalation: EscalationConfigSchema.default(() => defaults(EscalationConfigSchema)),
  forward_predictor: ForwardPredictorConfigSchema.default(() => defaults(ForwardPredictorConfigSchema)),
  /** Extensible Thinking — 2D routing grid (risk × uncertainty). */
  extensible_thinking: ExtensibleThinkingConfigSchema.default(() => defaults(ExtensibleThinkingConfigSchema)),
  /** Wave 1: Goal-Satisfaction Outer Loop (gated OFF by default). */
  goalLoop: GoalLoopConfigSchema.default(() => defaults(GoalLoopConfigSchema)),
  /** Wave 3: Agent-Facing Memory API (default ON, additive). */
  agent_memory: AgentMemoryConfigSchema.default(() => defaults(AgentMemoryConfigSchema)),
  /** Wave 2: Replan Engine (gated OFF by default, requires goalLoop). */
  replan: ReplanConfigSchema.default(() => defaults(ReplanConfigSchema)),
  /** Wave 4: Goal-driven agent-loop termination (gated OFF by default). */
  agentLoopGoalTermination: AgentLoopGoalTerminationConfigSchema.default(() =>
    defaults(AgentLoopGoalTerminationConfigSchema),
  ),
  /** Wave 5: Reactive micro-learning — bypass data gate when failure cluster forms. */
  reactiveLearning: ReactiveLearningConfigSchema.default(() => defaults(ReactiveLearningConfigSchema)),
  /** Wave 5: Skill hints — inject findSimilar results into agent prompts. Default ON. */
  skillHints: SkillHintsConfigSchema.default(() => defaults(SkillHintsConfigSchema)),
  /** Wave 6: Workflow registry (metadata surface). Default ON. */
  workflowRegistry: WorkflowRegistryConfigSchema.default(() => defaults(WorkflowRegistryConfigSchema)),
  /** A9 / T4: degradation status tracker (additive operator visibility). */
  degradation: DegradationConfigSchema.default(() => defaults(DegradationConfigSchema)),
  /** A10 / T6: goal-and-time grounding policy + thresholds. Extended actions opt-in. */
  goalGrounding: GoalGroundingConfigSchema.default(() => defaults(GoalGroundingConfigSchema)),
  /** C1: critic feature flags (historical-adversary mode, etc). Default OFF. */
  critic: CriticConfigSchema.default(() => defaults(CriticConfigSchema)),
  /**
   * W3 P3: opt-in delegation of L0 dispatch through the new WorkerBackend
   * abstraction (src/runtime). Default OFF so the 1996-test baseline is
   * bit-exact. When ON and a BackendSelector is wired into WorkerPoolImpl,
   * L0 tasks run through LocalInprocBackend; L1+ stays on the legacy path
   * until the follow-up migration.
   */
  useBackendAbstraction: z.boolean().default(false),
});

// ─── Fleet Governance schema ────────────────────────────────────────

const FleetConfigSchema = z.object({
  worker_identity_granularity: z.enum(['model', 'model+temp', 'full']).default('full'),
  probation_min_tasks: z.number().positive().default(30),
  demotion_window_tasks: z.number().positive().default(30),
  demotion_max_reentries: z.number().min(0).default(3),
  reentry_cooldown_sessions: z.number().positive().default(50),
  epsilon_worker: z.number().min(0.03).max(0.3).default(0.1),
  diversity_cap_pct: z.number().min(0.05).max(0.95).default(0.7),
  max_active_workers: z.number().positive().default(10),
  capability_min_traces: z.number().positive().default(5),
  negative_capability_threshold: z.number().min(0).max(1).default(0.6),
  staleness_penalty_per_cycle: z.number().min(0).max(1).default(0.9),
});

// ─── Agent schema (workspace-level Vinyan Agent identity) ──────────

/**
 * Workspace-level AgentProfile overrides. Config-first: these values
 * override DB defaults on every factory boot. When absent, AgentProfileStore
 * uses built-in defaults (see DEFAULT_AGENT_PREFERENCES).
 */
const AgentPreferencesConfigSchema = z.object({
  approval_mode: z.enum(['strict', 'interactive', 'trusting']).optional(),
  verbosity: z.enum(['quiet', 'normal', 'verbose']).optional(),
  default_thinking_level: z.enum(['off', 'low', 'medium', 'high']).optional(),
  language: z.enum(['en', 'th']).optional(),
});

const AgentConfigSchema = z.object({
  display_name: z.string().optional(),
  description: z.string().optional(),
  preferences: AgentPreferencesConfigSchema.optional(),
});

// ─── Persona agents (role-pure templates: developer, author, coordinator, etc.) ───

/**
 * Routing hints for specialist agent selection.
 * Used by the intent resolver to pick an agent based on task characteristics.
 */
const AgentRoutingHintsSchema = z.object({
  /** Minimum routing level this agent should handle. */
  min_level: z.number().min(0).max(3).optional(),
  /** Preferred task domains (e.g., 'code-mutation', 'reasoning'). */
  prefer_domains: z.array(z.string()).optional(),
  /** Preferred file extensions (e.g., '.ts', '.md'). */
  prefer_extensions: z.array(z.string()).optional(),
  /** Preferred frameworks (e.g., 'react', 'express'). */
  prefer_frameworks: z.array(z.string()).optional(),
});

/**
 * Capability claim — what the agent advertises it can do. Drives
 * task ⇄ agent matching by skills/roles instead of by id. Optional;
 * agents without claims fall back to inferred capabilities from
 * routing_hints at load time.
 */
const AgentCapabilitySchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9._-]*$/, 'capability id must be kebab/dot-case'),
  label: z.string().optional(),
  file_extensions: z.array(z.string()).optional(),
  action_verbs: z.array(z.string()).optional(),
  domains: z.array(z.string()).optional(),
  framework_markers: z.array(z.string()).optional(),
  role: z.string().optional(),
  evidence: z.enum(['builtin', 'evolved', 'synthesized', 'inferred']).default('builtin'),
  confidence: z.number().min(0).max(1).default(0.9),
});

/**
 * AgentSpec — specialist agent configuration. Multiple allowed per workspace.
 * Each spec has own persona (soul.md), ACL, and routing hints.
 * Distinct from the workspace singleton AgentProfile (id='local').
 */
export const AgentSpecSchema = z.object({
  /** Unique agent identifier (e.g., 'developer', 'author', 'coordinator'). */
  id: z.string().regex(/^[a-z][a-z0-9-]*$/, 'agent id must be kebab-case'),
  /** Human-readable name shown in CLI and prompts. */
  name: z.string(),
  /** One-line role description — used by intent resolver for auto-classification. */
  description: z.string(),
  /** Path to the agent's soul.md (persona). Defaults to `.vinyan/agents/<id>/soul.md`. */
  soul_path: z.string().optional(),
  /** Allowed tool names (intersection with routing level defaults, never widens). */
  allowed_tools: z.array(z.string()).optional(),
  /** Capability overrides (e.g., disable read_any) — intersection only. */
  capability_overrides: z
    .object({
      read_any: z.boolean().optional(),
      write_any: z.boolean().optional(),
      network: z.boolean().optional(),
      shell: z.boolean().optional(),
    })
    .optional(),
  /** Routing hints for the intent resolver. */
  routing_hints: AgentRoutingHintsSchema.optional(),
  /**
   * Capability claims — drives capability-first task ⇄ agent matching.
   * Optional. Loader fills inferred capabilities from routing_hints when
   * absent so existing config keeps working.
   */
  capabilities: z.array(AgentCapabilitySchema).optional(),
  /** Coarse role tags (e.g. 'editor', 'researcher', 'planner'). */
  roles: z.array(z.string()).optional(),
  /**
   * Phase-1 redesign: canonical persona role for the role-pure roster.
   * Drives A1 enforcement (Generator≠Verifier) and persona class taxonomy.
   * Distinct from the legacy `roles[]` tags. Optional for backward-compat
   * with config that pre-dates the redesign.
   */
  role: z
    .enum([
      'coordinator',
      'developer',
      'architect',
      'author',
      'reviewer',
      'assistant',
      'researcher',
      'mentor',
      'concierge',
    ])
    .optional(),
  /**
   * Phase A1 — id of the `RoleProtocol` this agent enforces on
   * non-conversational tasks. Must match the lowercase dot-namespaced
   * format (e.g. `'researcher.investigate'`). When unset, the agent
   * uses single-shot dispatch (legacy behavior).
   */
  role_protocol: z
    .string()
    .regex(
      /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/,
      "role_protocol must be lowercase dot-namespaced (e.g. 'researcher.investigate')",
    )
    .optional(),
  /** True if this is a built-in agent (shipped with Vinyan). */
  builtin: z.boolean().optional(),
});

export type AgentSpecConfig = z.infer<typeof AgentSpecSchema>;

// ─── Network schema (multi-instance coordination) ───────────────────

const APIConfigSchema = z.object({
  enabled: z.boolean().default(false),
  port: z.number().positive().default(3927),
  bind: z.string().default('127.0.0.1'),
  auth_required: z.boolean().default(true),
  session_compaction_threshold: z.number().positive().default(20),
  rate_limit_enabled: z.boolean().default(true),
});

const InstancesConfigSchema = z.object({
  enabled: z.boolean().default(false),
  listen_port: z.number().positive().default(3928),
  heartbeat_interval_ms: z.number().positive().default(15_000),
  heartbeat_timeout_ms: z.number().positive().default(45_000),
  peers: z
    .array(
      z.object({
        url: z.string(),
        trust_level: z.enum(['untrusted', 'provisional', 'established', 'trusted']).default('untrusted'),
      }),
    )
    .default([]),
});

const A2AConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** Max confidence for any A2A-received verdict (applied via clampFull). */
  confidence_cap: z.number().min(0).max(1).default(0.5),
  streaming_enabled: z.boolean().default(false),
  allowed_methods: z
    .array(z.enum(['tasks/send', 'tasks/get', 'tasks/cancel']))
    .default(['tasks/send', 'tasks/get', 'tasks/cancel']),
});

const KnowledgeSharingConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** Tier 0: relay file hash invalidations in real-time. */
  file_invalidation_enabled: z.boolean().default(true),
  /** Tier 2: batch exchange patterns/rules on sleep cycle. */
  batch_exchange_enabled: z.boolean().default(true),
  /** Max items in probation queue before rejecting new imports. */
  max_probation_queue: z.number().positive().default(100),
  /** Tier 3: gossip-based knowledge propagation for fleet scale. */
  gossip_enabled: z.boolean().default(false),
  /** Gossip fanout: number of peers to forward each item to. */
  gossip_fanout: z.number().positive().default(3),
  /** Max gossip hops before item is dropped. */
  gossip_max_hops: z.number().positive().default(6),
  /** Dedup window in ms for content-hash based deduplication. */
  gossip_dampening_window_ms: z.number().positive().default(10_000),
});

const TrustConfigSchema = z.object({
  /** Wilson LB threshold: untrusted → provisional. */
  promotion_untrusted_lb: z.number().min(0).max(1).default(0.6),
  /** Wilson LB threshold: provisional → established. */
  promotion_provisional_lb: z.number().min(0).max(1).default(0.7),
  /** Wilson LB threshold: established → trusted. */
  promotion_established_lb: z.number().min(0).max(1).default(0.8),
  /** Min interactions before first promotion. */
  promotion_min_interactions: z.number().positive().default(10),
  /** Consecutive failures to trigger demotion by one level. */
  demotion_on_consecutive_failures: z.number().positive().default(5),
  /** Days of inactivity before trust decays one level. */
  inactivity_decay_days: z.number().positive().default(7),
  /** Enable cross-instance trust attestation sharing. */
  trust_sharing_enabled: z.boolean().default(false),
  /** Max trust level achievable from remote attestations alone. */
  max_remote_trust: z.number().min(0).max(1).default(0.4),
  /** Min interactions before this instance can attest about a peer. */
  attestation_min_interactions: z.number().positive().default(20),
  /** Max attesters considered per subject (anti-Sybil). */
  attestation_max_attesters: z.number().positive().default(3),
});

const CoordinationConfigSchema = z.object({
  intent_declaration_enabled: z.boolean().default(false),
  negotiation_enabled: z.boolean().default(false),
  commitment_tracking_enabled: z.boolean().default(false),
  rooms_enabled: z.boolean().default(false),
  max_rooms: z.number().positive().default(50),
  max_message_history: z.number().positive().default(1000),
});

const TracingConfigSchema = z.object({
  distributed_enabled: z.boolean().default(false),
  w3c_trace_context_enabled: z.boolean().default(true),
  /** Sampling rate for distributed traces (0.0–1.0). */
  sample_rate: z.number().min(0).max(1).default(0.1),
});

const PolyglotConfigSchema = z.object({
  enabled_languages: z.array(z.string()).default(['typescript']),
  language_detection: z.enum(['auto', 'config']).default('auto'),
});

const MCPConfigSchema = z.object({
  server_enabled: z.boolean().default(false),
  client_servers: z
    .array(
      z.object({
        name: z.string(),
        command: z.string(),
        trust_level: z.enum(['untrusted', 'provisional', 'established', 'trusted']).default('untrusted'),
      }),
    )
    .default([]),
});

const NetworkConfigSchema = z.object({
  api: APIConfigSchema.optional(),
  instances: InstancesConfigSchema.optional(),
  polyglot: PolyglotConfigSchema.optional(),
  mcp: MCPConfigSchema.optional(),
  a2a: A2AConfigSchema.optional(),
  knowledge_sharing: KnowledgeSharingConfigSchema.optional(),
  trust: TrustConfigSchema.optional(),
  coordination: CoordinationConfigSchema.optional(),
  tracing: TracingConfigSchema.optional(),
});

// ─── Helper ──────────────────────────────────────────────────────────

/** Helper: parse an empty object to get all defaults from a schema with defaulted fields. */
function defaults<T extends z.ZodType>(schema: T): z.output<T> {
  return schema.parse({});
}

// ─── Engine Configuration (non-LLM reasoning engines) ──────────────

const EnginesConfigSchema = z.object({
  z3: z
    .object({
      enabled: z.boolean().default(false),
      /** Path to z3 binary (default: 'z3' from PATH). */
      path: z.string().default('z3'),
    })
    .default(() => ({ enabled: false, path: 'z3' })),
  human: z
    .object({
      enabled: z.boolean().default(false),
      /** Timeout in ms for human review response (default: 5 minutes). */
      timeout_ms: z.number().positive().default(300_000),
    })
    .default(() => ({ enabled: false, timeout_ms: 300_000 })),
});

export type EnginesConfig = z.infer<typeof EnginesConfigSchema>;

// ─── Profiles schema (W1 PR #1 — filesystem-scoped profile isolation) ─

/**
 * Profile name convention (matches AgentSpecSchema.id and w1-contracts §4
 * `source` naming): kebab-case, must start with a lowercase letter.
 */
const PROFILE_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/**
 * Profiles config — opt-in per-profile state isolation. When absent, all
 * existing single-profile deployments keep working (backwards compatible).
 * See docs/spec/w1-contracts.md §3, §4.
 */
const ProfilesConfigSchema = z
  .object({
    /** Name of the profile used when no --profile flag or VINYAN_PROFILE env var is set. */
    default: z.string().regex(PROFILE_NAME_PATTERN).default('default'),
    /**
     * When true, a store method called without a `profile` filter may return
     * rows from other profiles after logging a `profile:cross-read` audit
     * event. Default false (strict isolation).
     */
    allowedCrossProfileReads: z.boolean().default(false),
  })
  .default(() => ({ default: 'default', allowedCrossProfileReads: false }));

export type ProfilesConfig = z.infer<typeof ProfilesConfigSchema>;

// ─── Plugins config (W2 — PluginRegistry / MemoryProvider / Skill tools) ─

/**
 * Opt-in activation of the W2 plugin infrastructure: the PluginRegistry
 * build, DefaultMemoryProvider registration, SKILL.md tools, and
 * auto-activation of messaging adapters.
 *
 * Default master switch is OFF so existing deployments (and tests) see
 * byte-for-byte identical factory behavior. Enabling this block is
 * additive: it adds a `pluginRegistry` + `messagingLifecycle` + collected
 * `pluginWarnings` on the orchestrator return value, but never replaces
 * any existing component. See docs/spec/w1-contracts.md §5 + §9.A2.
 */
const PluginsConfigSchema = z
  .object({
    /** Master switch. Default OFF to preserve existing test behavior. */
    enabled: z.boolean().default(false),
    /** Permissive mode loads unsigned external plugins (demoted to 'speculative'). */
    permissive: z.boolean().default(false),
    /** Paths for discovery in addition to CWD / $VINYAN_HOME defaults. */
    extraDiscoveryPaths: z.array(z.string()).default([]),
    /** Memory provider activation. When false, registry still boots but memory is not activated. */
    activateMemory: z.boolean().default(true),
    /** Register and expose the three SKILL.md tools. */
    registerSkillTools: z.boolean().default(true),
    /** Register the session_search tool (FTS5 over memory_records). */
    registerSessionSearch: z.boolean().default(true),
    /** Activate each discovered messaging-adapter plugin at factory boot. */
    autoActivateMessagingAdapters: z.boolean().default(false),
  })
  .default(() => ({
    enabled: false,
    permissive: false,
    extraDiscoveryPaths: [],
    activateMemory: true,
    registerSkillTools: true,
    registerSessionSearch: true,
    autoActivateMessagingAdapters: false,
  }));

export type PluginsConfig = z.infer<typeof PluginsConfigSchema>;

// ─── Gateway config (messaging gateway — telegram, later slack/discord) ─

/**
 * Messaging gateway configuration. Opt-in — the gateway only activates
 * when `gateway.enabled === true` AND `plugins.enabled === true` (the adapter
 * registry lives in the plugin subsystem).
 *
 * Rendered as a sibling of `plugins` rather than a sub-block so operators can
 * keep the gateway toggles next to API keys in their config files — gateway
 * lifecycle is tied to runtime messaging, not to plugin discovery per se.
 */
const GatewayConfigSchema = z
  .object({
    /** Master switch for the messaging gateway. Default OFF. */
    enabled: z.boolean().default(false),
    /** Telegram adapter (bundled). */
    telegram: z
      .object({
        enabled: z.boolean().default(false),
        /**
         * Bot token. MAY be omitted in the config file and instead placed in
         * `$VINYAN_HOME/profiles/<profile>/secrets/telegram.token` — the
         * loader that inflates this config picks the file up when the field
         * is missing. When both are absent, Gateway logs a warning and skips
         * Telegram adapter activation (the rest of the gateway still boots).
         */
        botToken: z.string().optional(),
        /** Optional allowlist of Telegram chat IDs — empty = accept all. */
        allowedChats: z.array(z.string()).default([]),
        /** Long-poll timeout in seconds (Telegram's `timeout` parameter). */
        pollTimeoutSec: z.number().int().positive().default(30),
      })
      .default(() => ({ enabled: false, allowedChats: [], pollTimeoutSec: 30 })),
    /** Slack adapter (bundled) — Socket Mode (WebSocket, no inbound HTTP). */
    slack: z
      .object({
        enabled: z.boolean().default(false),
        /** App-level token (`xapp-…`) used to open Socket Mode connections. */
        appToken: z.string().optional(),
        /** Bot token (`xoxb-…`) used for `chat.postMessage`. */
        botToken: z.string().optional(),
        /** Optional allowlist of Slack channel IDs — empty = accept all. */
        allowedChannels: z.array(z.string()).default([]),
      })
      .default(() => ({ enabled: false, allowedChannels: [] })),
    /** Discord adapter (bundled) — Gateway v10 with intents. */
    discord: z
      .object({
        enabled: z.boolean().default(false),
        /** Bot token (used with `Authorization: Bot …`). */
        botToken: z.string().optional(),
        /**
         * Gateway intents — names from Discord's docs. Defaults cover the
         * MVP message-only scope.
         */
        intents: z.array(z.string()).default(['GUILDS', 'GUILD_MESSAGES', 'MESSAGE_CONTENT', 'DIRECT_MESSAGES']),
        /** Optional allowlist of Discord guild IDs — empty = accept all. */
        allowedGuilds: z.array(z.string()).default([]),
      })
      .default(() => ({
        enabled: false,
        intents: ['GUILDS', 'GUILD_MESSAGES', 'MESSAGE_CONTENT', 'DIRECT_MESSAGES'],
        allowedGuilds: [],
      })),
    /**
     * Per-trust-tier token-bucket rate limits. Falls back to the defaults
     * baked into `GatewayRateLimiter` when absent. See
     * src/gateway/security/rate-limiter.ts for the defaults.
     */
    rateLimit: z
      .object({
        paired: z
          .object({
            capacity: z.number().int().positive().default(20),
            refillPerSec: z
              .number()
              .positive()
              .default(20 / 60),
          })
          .optional(),
        unpaired: z
          .object({
            capacity: z.number().int().positive().default(3),
            refillPerSec: z
              .number()
              .positive()
              .default(3 / 60),
          })
          .optional(),
      })
      .optional(),
  })
  .default(() => ({
    enabled: false,
    telegram: { enabled: false, allowedChats: [], pollTimeoutSec: 30 },
    slack: { enabled: false, allowedChannels: [] },
    discord: {
      enabled: false,
      intents: ['GUILDS', 'GUILD_MESSAGES', 'MESSAGE_CONTENT', 'DIRECT_MESSAGES'],
      allowedGuilds: [],
    },
  }));

export type GatewayConfig = z.infer<typeof GatewayConfigSchema>;

// ─── Root schema ─────────────────────────────────────────────────────

export const VinyanConfigSchema = z.object({
  version: z.number().default(1),
  oracles: z.record(z.string(), OracleConfigSchema).default({
    ast: { enabled: true, languages: ['typescript'], tier: 'deterministic', timeout_behavior: 'block' },
    type: { enabled: true, command: 'tsc --noEmit', tier: 'deterministic', timeout_behavior: 'block' },
    dep: { enabled: true, tier: 'heuristic', timeout_behavior: 'block' },
    test: { enabled: false, timeout_ms: 5000, tier: 'deterministic', timeout_behavior: 'warn' },
    lint: { enabled: false, timeout_ms: 1000, tier: 'deterministic', timeout_behavior: 'warn' },
    // Phase 2.5 Common Sense Substrate — disabled by default until M3 (surprise
    // activation) and M4 (sleep-cycle promotion) are wired.
    // See docs/design/commonsense-substrate-system-design.md
    commonsense: { enabled: false, timeout_ms: 200, tier: 'pragmatic', timeout_behavior: 'warn' },
  }),
  /** Orchestrator config — routing, isolation, evolution, escalation. */
  orchestrator: OrchestratorConfigSchema.optional(),
  /** Fleet Governance — worker identity, probation, demotion, diversity. */
  fleet: FleetConfigSchema.optional(),
  /** Network — multi-instance coordination, A2A, trust, knowledge sharing. */
  network: NetworkConfigSchema.optional(),
  /**
   * Economy Operating System — cost tracking, budgets, market, federation.
   *
   * `.prefault({})` (not `.optional()` and not `.default({})`): an absent
   * `economy` key must still run EconomyConfigSchema's own defaults, which is
   * what makes `enabled: true` actually take effect. `.default({})` would
   * short-circuit to a bare `{}`, leaving `config.economy.enabled` undefined
   * while the inferred type claimed a full EconomyConfig. An explicit
   * `{"economy": {"enabled": false}}` still parses to false, so the operator
   * off-switch is preserved.
   */
  economy: EconomyConfigSchema.prefault({}),
  /** Hallucination Mitigation System — claim grounding, overconfidence, cross-validation. */
  hms: HMSConfigSchema.optional(),
  /** Non-LLM reasoning engines — Z3 constraint solver, human-in-the-loop bridge. */
  engines: EnginesConfigSchema.optional(),
  /**
   * Ecosystem layer (runtime FSM + commitments + departments + teams +
   * volunteer). See docs/design/vinyan-os-ecosystem-plan.md.
   * Disabled by default — opt in via `ecosystem.enabled: true`.
   */
  ecosystem: z
    .object({
      enabled: z.boolean().default(false),
      departments: z
        .array(
          z.object({
            id: z.string().min(1),
            anchor_capabilities: z.array(z.string().min(1)).min(1),
            min_match_count: z.number().int().positive().default(1),
          }),
        )
        .default([]),
      /** Reconciliation sweep cadence. Default 5 min; 0 disables. */
      reconcile_interval_ms: z.number().int().nonnegative().default(300_000),
      /**
       * When true, engine-selector excludes workers whose runtime state is
       * dormant/awakening before scoring. Default true — safe when no manager
       * is wired (no-op filter).
       */
      runtime_gate_selection: z.boolean().default(true),
      /**
       * Deadline (ms from now) stamped on commitments opened via the
       * volunteer-fallback path in EngineSelector. The normal bid flow
       * derives its deadline from task facts; the fallback has no task
       * object in scope, so this value acts as a backstop. Default 10 min.
       */
      volunteer_fallback_deadline_ms: z.number().int().positive().default(600_000),
    })
    .optional(),
  /**
   * Hybrid session storage (Phase 2 of the JSONL migration). Source of
   * truth migrates from SQLite-only to per-session JSONL files; SQLite
   * becomes a derived index. Disabled by default until Phase 2 lands
   * across all production callers (`serve.ts`, `chat.ts`).
   */
  session: z
    .object({
      dualWrite: z
        .object({
          /**
           * When true, every SessionManager mutator appends a JSONL line
           * before writing SQLite. JSONL is the source of truth; SQLite
           * is dual-written for reads. Default false in Phase 2.
           */
          enabled: z.boolean().default(false),
          /**
           * When true, SessionManager runs `verifySessionIntegrity` on a
           * sampled basis after every N writes. Off by default; opt in
           * for staging.
           */
          verify: z.boolean().default(false),
        })
        .optional(),
      hardDelete: z
        .object({
          /**
           * `tombstone` (default) moves the session subdir to
           * `<sessionsDir>/.tombstones/<id>-<purgedAt>/` and preserves
           * the JSONL audit chain (I16). `purge` deletes the subdir
           * outright — operator-opt-in for GDPR-style "right to forget".
           */
          policy: z.enum(['tombstone', 'purge']).default('tombstone'),
        })
        .optional(),
      /**
       * Phase 3 read flips. Each flag turns one SessionManager read method
       * over from the SQLite path to the JSONL adapter. Per-method so a
       * regression on one flip can be reverted without dragging the others.
       * `fallbackToSqlite` keeps the legacy path available when the JSONL
       * adapter has no log for a given session (legacy sessions, A9).
       */
      readFromJsonl: z
        .object({
          getTurn: z.boolean().default(false),
          getTurns: z.boolean().default(false),
          getRecentTurns: z.boolean().default(false),
          getMessageCount: z.boolean().default(false),
          getSessionWorkingMemory: z.boolean().default(false),
          listSessionTasks: z.boolean().default(false),
          listSessions: z.boolean().default(false),
          fallbackToSqlite: z.boolean().default(true),
        })
        .optional(),
    })
    .optional(),
  /** Workspace-level Vinyan Agent identity (name, description, preferences). */
  agent: AgentConfigSchema.optional(),
  /**
   * Agentic-workflow behavior — approval gating and timeouts before dispatch.
   * Phase E: lets long-form creative workflows surface the plan to the user
   * before execution instead of running silently.
   */
  workflow: z
    .object({
      /**
       * Whether the orchestrator should emit `workflow:plan_ready` and wait
       * for user approval before running. The classifier
       * (`classifyApprovalRequirement`) refines this into one of:
       *   - 'none'             → dispatch immediately
       *   - 'agent-discretion' → review window; auto-decide on timeout
       *   - 'human-required'   → only a human may decide; no auto-approve
       * 'auto' = require an `agent-discretion` review window for long-form
       * goals (length ≥ 60), 'none' for short / clear goals. Plans with
       * human-only steps (clarify / choose / decide / `human-input`) ALWAYS
       * upgrade to 'human-required' regardless of this setting.
       */
      requireUserApproval: z.union([z.boolean(), z.literal('auto')]).default('auto'),
      /**
       * Review window for the approval gate. Applies to BOTH modes but with
       * different timeout behaviour:
       *   - 'agent-discretion': on timeout, Vinyan auto-decides via
       *     `evaluateAutoApproval` (read-only → approve; mutating → reject).
       *   - 'human-required':   on timeout, the executor surfaces an honest
       *     "human decision required" failure. Vinyan NEVER auto-approves
       *     a human-required plan.
       * Default 3 minutes — long enough for an attentive user to review the
       * plan card, short enough that an absent user does not block the
       * worker indefinitely. Verdicts are surfaced via
       * `workflow:plan_approved` / `workflow:plan_rejected` with
       * `auto: true` so dashboards can distinguish a human approval from
       * Vinyan's deferred judgement (or an honest human-required timeout).
       */
      approvalTimeoutMs: z.number().positive().default(180_000),
    })
    .optional(),
  /**
   * External Coding CLI (CLI Delegate) permissions. Everything asks a human
   * unless relaxed here. Git mutations always ask, whatever this says.
   */
  codingCli: z
    .object({
      permissions: z
        .object({
          /** Run commands that only read (`ls`, `grep`, ...) without asking. */
          autoApproveReadOnly: z.boolean().default(false),
          /** `false` lets the CLI edit files inside the task's scope without asking. */
          requireHumanForWrites: z.boolean().default(true),
          /** `false` lets the CLI run any non-git-mutating shell command without asking. */
          requireHumanForShell: z.boolean().default(true),
        })
        .optional(),
    })
    .optional(),
  /**
   * Realtime streaming (Phase 2). When `assistantDelta: true`, LLM providers
   * use their native SSE/stream APIs and the orchestrator emits
   * `agent:text_delta` events on the bus as tokens arrive. Purely
   * observational — NEVER affects governance decisions (A3). Default false
   * to keep the legacy non-streaming path the opt-out baseline.
   */
  streaming: z
    .object({
      assistantDelta: z.boolean().default(false),
    })
    .optional(),
  /**
   * Specialist persona fleet (developer, author, reviewer, etc. + custom).
   * When omitted/empty, the built-in role-pure roster is merged by the loader.
   * CLI `vinyan agent add` appends here and writes back to vinyan.json.
   */
  agents: z.array(AgentSpecSchema).optional(),
  /**
   * Profiles — filesystem-scoped isolation (W1 PR #1). Optional for
   * backwards compatibility. When present, selects default profile and
   * configures cross-profile read policy.
   */
  profiles: ProfilesConfigSchema.optional(),
  /**
   * Plugins (W2 PluginRegistry + MemoryProvider + Skill tools). Opt-in;
   * master `enabled` flag is OFF by default so existing deployments are
   * bit-for-bit identical until the operator flips it on. See
   * docs/spec/w1-contracts.md §5.
   */
  plugins: PluginsConfigSchema.optional(),
  /**
   * Messaging gateway (Telegram today; Slack/Discord later). Opt-in;
   * requires `plugins.enabled === true` as well, since adapters ride the
   * plugin registry. Disabled by default so existing deployments are not
   * affected until the operator flips both switches.
   */
  gateway: GatewayConfigSchema.optional(),
  /**
   * Experimental feature flags. These guard in-flight redesigns so partial
   * landings can ship behind a config gate without breaking default behavior.
   * Flags may be removed at any time once the work graduates — never rely on
   * a flag being present in long-lived config.
   */
  experimental: z
    .object({
      /**
       * Persona+skill composition (Phase 1–4 redesign). Phase 1 lands the
       * role-pure persona roster and `effectiveTrust` scoring with no skill
       * consumers, so default ON has no behavior change. Later phases wire
       * skill loading, ACL composition, auction skill awareness, and the
       * planner-level A1 enforcement under this same flag.
       */
      persona_skill_composition: z.boolean().default(true),
    })
    .optional(),
  /**
   * Phase-15 Item 1 — runtime skill acquisition from a remote registry.
   * The `LocalHubAcquirer` already supports a cache-miss → import → rescan
   * flow when both an importer and a `discoverCandidateIds` hook are
   * supplied (Phase 14 Item 1). This config wires the hook from a static
   * candidate map plus an adapter selector. When omitted (or `adapter:
   * 'none'`), the acquirer stays local-only — same as Phase 14 default.
   *
   * Adapter choice is operator-level: 'github' fetches from public GitHub
   * repos via the existing `GitHubAdapter`; 'agentskills' fetches from
   * agentskills.io. Both run skill content through the importer's
   * quarantine + gate + critic + promotion pipeline before the skill ever
   * enters `.vinyan/skills/`.
   */
  skills: z
    .object({
      /**
       * Hybrid skill redesign — controls which skill layer drives runtime
       * dispatch.
       *
       *   - `'simple'` (default) — Claude-Code-style file-watcher layer. Drop
       *     `~/.vinyan/skills/<name>/SKILL.md` (frontmatter `name` + `description`
       *     + body) and it works on the next session. No tier ladder, no
       *     auction matching, no learning loop.
       *   - `'epistemic'` — heavy-schema layer (Phases 1-15.5: ACL composition,
       *     content-hashed SKILL.md, Wilson LB tier graduation, autonomous
       *     skill creator, hub fetch). Power users who want A1-A9 enforcement.
       *   - `'both'` — simple as the day-1 surface; epistemic as the audited
       *     stack; bridge auto-graduates simple skills with sufficient outcome
       *     evidence into the heavy schema.
       *
       * `'simple'` ships as the default because the heavy schema's authoring
       * cost (Zod validation, tier declaration, capability vectors, content
       * hash) was the dominant reason hand-authored skills never reached
       * users in practice — see the persona/skill redesign retrospective.
       */
      mode: z.enum(['simple', 'epistemic', 'both']).default('simple'),
      /**
       * Simple-layer sub-config. Controls Claude-Code-style file watcher,
       * description matching, and lazy body injection.
       */
      simple: z
        .object({
          /** Master switch for the simple layer. Defaults true. */
          enabled: z.boolean().default(true),
          /**
           * Override `~/.vinyan/skills/` (user-global) location. Mainly for
           * tests; users almost never set this.
           */
          user_dir: z.string().optional(),
          /**
           * Override the project-scoped skills dir
           * (`<workspace>/.vinyan/skills/`). Mainly for tests.
           */
          project_dir: z.string().optional(),
          /**
           * Watcher debounce window in ms. Default 200ms — avoids storms
           * from atomic-rename editors.
           */
          watcher_debounce_ms: z.number().int().positive().default(200),
          /**
           * Minimum description ↔ task similarity required to inline a
           * skill body. Default 0.15 (Jaccard). Lower = more skills inlined
           * but more noise; higher = stricter relevance.
           */
          match_threshold: z.number().min(0).max(1).default(0.15),
          /** Max number of skill bodies inlined per task. Default 3. */
          match_top_k: z.number().int().min(1).default(3),
        })
        .default({
          enabled: true,
          watcher_debounce_ms: 200,
          match_threshold: 0.15,
          match_top_k: 3,
        }),
      discovery: z
        .object({
          /**
           * Per-capability list of skill IDs to attempt fetching when the
           * runtime gap analysis surfaces an unmet capability. Format
           * depends on the chosen adapter — `github` expects `owner/repo`
           * or `owner/repo#path`; `agentskills` expects the slug.
           *
           * Example:
           *   { "lang.typescript": ["vinyan-skills/ts-coding"],
           *     "code.refactor": ["vinyan-skills/refactor-extract"] }
           */
          candidates: z.record(z.string(), z.array(z.string())).default({}),
          /**
           * Which transport to use when fetching the candidates above.
           * 'none' (default) leaves the runtime local-only — config-list
           * is observed but never fetched. Operators must opt into a
           * network adapter explicitly.
           */
          adapter: z.enum(['none', 'github', 'agentskills']).default('none'),
          /**
           * Optional GitHub auth token forwarded to `GitHubAdapter`.
           * Public repos work without it; private orgs / rate-limited
           * pulls need a PAT.
           */
          github_token: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  /**
   * Specialist registry — downstream generators / editors that Vinyan
   * formats final prompts for (Runway, Veo, Pika, Suno, Udio, Midjourney,
   * Flux, CapCut/manual, Premiere/manual, …). Three built-in seeds
   * (`manual-edit-spec`, `runway-gen-4.5`, `suno-v5`, `midjourney-v7`)
   * are registered automatically; this config block adds operator-supplied
   * entries that REUSE one of the registered adapters via `adapterId`.
   * Config never injects adapter code — that's a PR-reviewed code change.
   */
  specialists: z
    .array(
      // Inline-imported to keep the schema a single tree for `z.infer`.
      // Specialist registry keeps the canonical shape.
      z.object({
        id: z
          .string()
          .min(1)
          .max(64)
          .regex(
            /^[a-z][a-z0-9-]*\.?[a-z0-9-]*$/,
            'specialist id must be kebab-case (a-z, 0-9, -, optional dot for version)',
          ),
        displayName: z.string().min(1).max(120),
        medium: z.enum(['video', 'audio', 'image', 'edit-spec', 'multi']),
        grammar: z.enum([
          'prose-detailed',
          'prose-medium',
          'prose-concise',
          'lyric-blocks',
          'subject-style-flags',
          'json-spec',
          'edit-script',
        ]),
        adapterId: z.string().min(1).max(64),
        description: z.string().min(1).max(280),
        defaultParameters: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      }),
    )
    .optional(),
});

export type VinyanConfig = z.infer<typeof VinyanConfigSchema>;

/**
 * The shape callers WRITE (vinyan.json), before defaults are applied.
 * Distinct from `VinyanConfig`, which is the shape after parsing — e.g.
 * `economy` is required in the output (it is prefaulted) but must stay
 * omittable in a hand-written config file.
 */
export type VinyanConfigInput = z.input<typeof VinyanConfigSchema>;
export type OracleConfig = z.infer<typeof OracleConfigSchema>;
