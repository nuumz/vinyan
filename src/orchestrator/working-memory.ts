/**
 * Working Memory — per-task in-memory store for failed approaches,
 * hypotheses, uncertainties, and scoped facts.
 *
 * All arrays are bounded with eviction policies to prevent
 * prompt bloat during long retry loops.
 *
 * Source of truth: spec/tdd.md §16.2 (Learn step)
 */

import type { VinyanBus } from '../core/bus.ts';
import { sanitizeForPrompt } from '../guardrails/index.ts';
import type { AgentSessionSummary, WorkingMemoryState } from './types.ts';

export const MAX_FAILED_APPROACHES = 20;
export const MAX_HYPOTHESES = 10;
export const MAX_UNCERTAINTIES = 10;
export const MAX_SCOPED_FACTS = 50;
export const MAX_PLAN_SIGNATURES = 20;

/** Threshold at which memory pressure is considered high enough to warn. */
const EVICTION_WARNING_THRESHOLD = 10;

/** Callback to archive evicted/completed failed approaches to persistent storage. */
export type FailedApproachArchiver = (entry: WorkingMemoryState['failedApproaches'][number]) => void;

export class WorkingMemory {
  private failedApproaches: WorkingMemoryState['failedApproaches'] = [];
  private activeHypotheses: WorkingMemoryState['activeHypotheses'] = [];
  private unresolvedUncertainties: WorkingMemoryState['unresolvedUncertainties'] = [];
  private scopedFacts: WorkingMemoryState['scopedFacts'] = [];
  private priorAttempts: AgentSessionSummary[] = [];
  private planSignatures: string[] = [];
  /** Wave 1 gap fix: track idempotent hydration so prepareExecution can
   *  safely run on every outer-loop iteration without duplicating entries. */
  private sessionHydrated = false;
  private crossTaskLoaded = false;
  /**
   * Accountability slice 4: most recent deterministic accountability grade
   * computed by GoalEvaluator at the end of the previous outer-loop
   * iteration. Read by core-loop so the next iteration's critic sees what
   * the orchestrator's deterministic verifier said about the last attempt.
   *
   * A1-safe: this is data threaded between iterations, not a verdict the
   * critic adopts. The critic still produces its own independent review.
   */
  private lastAccountabilityGrade?: 'A' | 'B' | 'C';
  private lastBlockerCategories: string[] = [];
  /**
   * Slice 4 follow-up: snapshot of the previous iteration's prediction
   * error (worker self-grade vs deterministic grade). Read by core-loop
   * to thread a calibration warning into the next critic prompt when the
   * worker has been overconfident. Inline-typed to avoid a cycle with
   * goal-evaluator.ts.
   */
  private lastPredictionError?: {
    selfGrade: 'A' | 'B' | 'C';
    deterministicGrade: 'A' | 'B' | 'C';
    magnitude: 'aligned' | 'minor' | 'severe';
    direction: 'aligned' | 'overconfident' | 'underconfident';
  };
  private bus?: VinyanBus;
  private taskId?: string;
  private archiver?: FailedApproachArchiver;

  constructor(options?: { bus?: VinyanBus; taskId?: string; archiver?: FailedApproachArchiver }) {
    this.bus = options?.bus;
    this.taskId = options?.taskId;
    this.archiver = options?.archiver;
  }

  recordFailedApproach(
    approach: string,
    oracleVerdict: string,
    verdictConfidence?: number,
    failureOracle?: string,
    classifiedFailures?: Array<{
      category: string;
      file?: string;
      line?: number;
      message: string;
      severity: 'error' | 'warning';
      suggestedFix?: string;
    }>,
    counterfactualConstraints?: Array<{
      category: string;
      negativeDirective: string;
      failureCount: number;
      evidence: string[];
    }>,
  ): void {
    if (this.failedApproaches.length >= MAX_FAILED_APPROACHES) {
      // EO #8: Evict lowest-confidence approach (least informative) instead of FIFO
      // NOTE: undefined confidence → 0.5 (unknown ≠ low; treat as neutral)
      let minIdx = 0;
      for (let i = 1; i < this.failedApproaches.length; i++) {
        const conf = this.failedApproaches[i]!.verdictConfidence ?? 0.5;
        if (conf < (this.failedApproaches[minIdx]!.verdictConfidence ?? 0.5)) {
          minIdx = i;
        }
      }
      // G2: Archive evicted entry before removal — preserves forensic trail
      const evicted = this.failedApproaches[minIdx]!;
      try {
        this.archiver?.(evicted);
      } catch {
        // Archival is best-effort — eviction proceeds regardless
      }
      this.failedApproaches.splice(minIdx, 1);
    }
    // Storage-layer sanitization: sanitize LLM-generated text at write time (not just at prompt assembly)
    this.failedApproaches.push({
      approach: sanitizeForPrompt(approach).cleaned,
      oracleVerdict: sanitizeForPrompt(oracleVerdict).cleaned,
      timestamp: Date.now(),
      verdictConfidence,
      failureOracle,
      classifiedFailures,
      counterfactualConstraints,
    });

    // G3: Emit memory pressure warning for GAP-H FC4 detection
    if (this.bus && this.taskId && this.failedApproaches.length >= EVICTION_WARNING_THRESHOLD) {
      this.bus.emit('memory:eviction_warning', {
        taskId: this.taskId,
        evictionCount: this.failedApproaches.length,
        memoryPressure: this.failedApproaches.length / MAX_FAILED_APPROACHES,
      });
    }
  }

  addHypothesis(hypothesis: string, confidence: number, source: string): void {
    if (this.activeHypotheses.length >= MAX_HYPOTHESES) {
      // Evict lowest-confidence hypothesis
      let minIdx = 0;
      for (let i = 1; i < this.activeHypotheses.length; i++) {
        if (this.activeHypotheses[i]!.confidence < this.activeHypotheses[minIdx]!.confidence) {
          minIdx = i;
        }
      }
      this.activeHypotheses.splice(minIdx, 1);
    }
    this.activeHypotheses.push({ hypothesis, confidence, source });
  }

  removeHypotheses(source: string): void {
    this.activeHypotheses = this.activeHypotheses.filter((h) => h.source !== source);
  }

  addUncertainty(area: string, selfModelConfidence: number, suggestedAction: string): void {
    if (this.unresolvedUncertainties.length >= MAX_UNCERTAINTIES) {
      this.unresolvedUncertainties.shift(); // evict oldest
    }
    this.unresolvedUncertainties.push({ area, selfModelConfidence, suggestedAction });
  }

  addScopedFact(target: string, pattern: string, verified: boolean, hash: string): void {
    if (this.scopedFacts.length >= MAX_SCOPED_FACTS) {
      this.scopedFacts.shift(); // evict oldest
    }
    this.scopedFacts.push({ target, pattern, verified, hash });
  }

  /** Add retry context from a prior agentic session (Phase 6.3). */
  addPriorAttempt(summary: AgentSessionSummary): void {
    this.priorAttempts.push(summary);
  }

  /** Wave 2: record a plan signature for replan-novelty tracking. FIFO-bounded. */
  recordPlanSignature(sig: string): void {
    if (this.planSignatures.length >= MAX_PLAN_SIGNATURES) this.planSignatures.shift();
    this.planSignatures.push(sig);
  }

  /** Wave 2: return a copy of prior plan signatures for the outer loop replan gate. */
  getPriorPlanSignatures(): string[] {
    return [...this.planSignatures];
  }

  /** Wave 1 gap fix: idempotent hydration flags. prepareExecution sets
   *  these once per task to prevent double-hydration across outer-loop
   *  iterations (which would otherwise duplicate prior approaches + facts). */
  isSessionHydrated(): boolean {
    return this.sessionHydrated;
  }
  markSessionHydrated(): void {
    this.sessionHydrated = true;
  }
  isCrossTaskLoaded(): boolean {
    return this.crossTaskLoaded;
  }
  markCrossTaskLoaded(): void {
    this.crossTaskLoaded = true;
  }

  /** Wave 1: attach an archiver if not already set. Used by goal-loop hand-off where
   *  WorkingMemory is created outside prepareExecution but still needs archiving. */
  attachArchiver(archiver: FailedApproachArchiver): void {
    if (!this.archiver) this.archiver = archiver;
  }

  /**
   * Accountability slice 4: record the deterministic A/B/C grade and any
   * blocker categories computed by GoalEvaluator after the previous
   * iteration. Subsequent iterations' critic prompt reads these so the
   * reviewer is anchored on what the orchestrator's verifier already said.
   *
   * Idempotent: each outer-loop iteration overwrites the previous record;
   * we only carry the most recent verdict, not full history (failed
   * approaches already capture history in prose form).
   */
  recordAccountabilityResult(grade: 'A' | 'B' | 'C', blockerCategories: string[]): void {
    this.lastAccountabilityGrade = grade;
    // Deduplicate while preserving order; cap to a small list to keep prompts terse.
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const c of blockerCategories) {
      if (typeof c !== 'string' || c.length === 0) continue;
      if (seen.has(c)) continue;
      seen.add(c);
      deduped.push(c);
      if (deduped.length >= 6) break;
    }
    this.lastBlockerCategories = deduped;
  }

  /** Read the previous iteration's grade (undefined on first iteration). */
  getLastAccountabilityGrade(): 'A' | 'B' | 'C' | undefined {
    return this.lastAccountabilityGrade;
  }

  /** Read previous iteration's blocker categories (empty on first iteration). */
  getLastBlockerCategories(): string[] {
    return [...this.lastBlockerCategories];
  }

  /**
   * Slice 4 follow-up — record the prediction-error verdict from the previous
   * outer-loop iteration. Idempotent: most-recent-wins.
   *
   * A1-safe: pure data threaded between iterations. The next critic still
   * produces an independent review; this is anchoring, not adoption.
   */
  recordPredictionError(error: {
    selfGrade: 'A' | 'B' | 'C';
    deterministicGrade: 'A' | 'B' | 'C';
    magnitude: 'aligned' | 'minor' | 'severe';
    direction: 'aligned' | 'overconfident' | 'underconfident';
  }): void {
    this.lastPredictionError = { ...error };
  }

  /** Read the previous iteration's prediction error (undefined on first iteration). */
  getLastPredictionError():
    | {
        selfGrade: 'A' | 'B' | 'C';
        deterministicGrade: 'A' | 'B' | 'C';
        magnitude: 'aligned' | 'minor' | 'severe';
        direction: 'aligned' | 'overconfident' | 'underconfident';
      }
    | undefined {
    return this.lastPredictionError ? { ...this.lastPredictionError } : undefined;
  }

  /** G2: Archive all remaining failed approaches to persistent storage at task end.
   *  Called before WorkingMemory instance is discarded. */
  archiveRemainingApproaches(): void {
    if (!this.archiver) return;
    for (const entry of this.failedApproaches) {
      try {
        this.archiver(entry);
      } catch {
        // Best-effort — continue archiving remaining entries
      }
    }
  }

  /** Returns a deep copy — safe for serialization across process boundaries. */
  getSnapshot(): WorkingMemoryState {
    return JSON.parse(
      JSON.stringify({
        failedApproaches: this.failedApproaches,
        activeHypotheses: this.activeHypotheses,
        unresolvedUncertainties: this.unresolvedUncertainties,
        scopedFacts: this.scopedFacts,
        ...(this.priorAttempts.length > 0 ? { priorAttempts: this.priorAttempts } : {}),
        ...(this.planSignatures.length > 0 ? { planSignatures: [...this.planSignatures] } : {}),
      }),
    );
  }
}
