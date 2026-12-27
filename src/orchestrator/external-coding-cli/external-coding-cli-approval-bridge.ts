/**
 * Approval bridge — translates external-CLI permission prompts into Vinyan
 * approvals.
 *
 * Policy chain (deterministic, A3), first match wins:
 *   1. Edit of an evaluator file or a `forbiddenScope` path → reject.
 *   2. `allowDangerousSkipPermissions` → approve.
 *   3. Git commit/push/tag/... → human, regardless of any other config
 *      (matches user's CLAUDE.md hard rule).
 *   4. Shell → approve when `requireHumanForShell` is off, or when
 *      `autoApproveReadOnly` is on and the command only reads.
 *   5. Edit → approve when `requireHumanForWrites` is off AND the file is
 *      inside the task's scope and not a file that configures git or the CLI.
 *   6. Anything else → human (default-deny posture).
 *
 * Human approvals delegate to {@link ApprovalGate} (existing Vinyan
 * primitive). Timeouts auto-reject. Decisions are recorded for replay (A8).
 */
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { Glob } from 'bun';
import type { VinyanBus } from '../../core/bus.ts';
import type { ApprovalGate } from '../approval-gate.ts';
import { canonicalize, evaluatorWriteViolation } from '../evaluator-boundary.ts';
import type {
  ApprovalDecision,
  ApprovalPolicy,
  CodingCliApprovalRequest,
  CodingCliEventBase,
  CodingCliProviderId,
  CodingCliSessionState,
  CodingCliTask,
} from './types.ts';

export interface ApprovalBridgeOptions {
  bus: VinyanBus;
  approvalGate: ApprovalGate;
  policy: ApprovalPolicy;
  /** Defaults to 5 minutes — caller may shorten for headless runs. */
  humanTimeoutMs?: number;
}

/** What the policy needs to know about the task beyond the request itself. */
export interface ApprovalScope {
  /** Effective policy for this task. Defaults to the operator's. */
  policy?: ApprovalPolicy;
  /** Needed to judge edits; without it no edit is auto-approved. */
  workspace?: Workspace;
  /** Nobody answered the last request: refuse at once instead of waiting again. */
  unattended?: boolean;
}

export interface ApprovalBridgeContext extends ApprovalScope {
  taskId: string;
  sessionId?: string;
  codingCliSessionId: string;
  providerId: CodingCliProviderId;
  state: CodingCliSessionState;
}

export type PolicyDecision = 'auto-approve' | 'require-human' | 'reject';

export interface PolicyEvaluation {
  decision: PolicyDecision;
  reason: string;
}

export interface ApprovalResolution {
  decision: ApprovalDecision;
  decidedBy: 'policy' | 'human' | 'timeout';
  decidedAt: number;
  reason: string;
  policy: PolicyEvaluation;
}

const GIT_VERBS = new Set(['commit', 'push', 'tag', 'rebase', 'reset', 'merge', 'cherry-pick']);

/** Commands that only read, given that nothing below appears in the arguments. */
const READ_ONLY_COMMANDS = new Set([
  'cat',
  'ls',
  'pwd',
  'echo',
  'head',
  'tail',
  'wc',
  'stat',
  'file',
  'which',
  'whereis',
  'find',
  'grep',
  'rg',
]);
/** Chaining, redirection and substitution: the first word no longer says what runs. */
const SHELL_COMPOSITION = /[;&|<>`\n\r]|\$\(/;
/** Flags that make `find` or `rg` write, delete or execute; `file -C` writes. */
const SIDE_EFFECT_FLAGS = /(^|\s)(-delete|-exec\w*|-ok\w*|-fprint\w*|-fls|--pre\b|--hostname-bin\b|-C\b|--compile\b)/;

/** Conservative — if unsure, false. */
function isReadOnlyCommand(command: string): boolean {
  const trimmed = command.trim();
  if (SHELL_COMPOSITION.test(trimmed)) return false;
  const [head = '', ...rest] = trimmed.split(/\s+/);
  if (!READ_ONLY_COMMANDS.has(head)) return false;
  // `-C` is harmless context lines for grep and rg.
  const args = head === 'grep' || head === 'rg' ? rest.filter((a) => !a.startsWith('-C')) : rest;
  return !SIDE_EFFECT_FLAGS.test(args.join(' '));
}

/**
 * Whether the command could run a git mutation, anywhere in it (`cd x && git
 * push`, `git -C x commit`). Errs towards asking a human.
 */
function detectGitMutation(command: string): boolean {
  return command
    .toLowerCase()
    .split(/[;&|\n\r]+/)
    .some((part) => {
      const [, afterGit] = part.match(/\bgit\b(.*)/) ?? [];
      return afterGit !== undefined && afterGit.split(/[^a-z-]+/).some((word) => GIT_VERBS.has(word));
    });
}

/** Writing these changes what git or a later CLI run executes, and git status does not show most of it. */
const TOOL_CONFIG = /(^|\/)(\.git|\.claude|\.mcp\.json|\.husky|\.github)(\/|$)/i;

type Workspace = Pick<CodingCliTask, 'cwd' | 'allowedScope' | 'forbiddenScope'>;

function isWithin(target: string, dir: string): boolean {
  const rel = relative(dir, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function matchesScope(target: string, scope: string, cwd: string): boolean {
  if (isWithin(target, canonicalize(resolve(cwd, scope)))) return true;
  return new Glob(scope).match(
    relative(canonicalize(resolve(cwd)), target)
      .split(sep)
      .join('/'),
  );
}

export class CodingCliApprovalBridge {
  private readonly bus: VinyanBus;
  private readonly gate: ApprovalGate;
  private readonly policy: ApprovalPolicy;
  private readonly humanTimeoutMs: number;
  /** Active human-approval keys — used to dedupe and to support cancel. */
  private readonly active = new Map<string, { ctx: ApprovalBridgeContext; request: CodingCliApprovalRequest }>();

  constructor(opts: ApprovalBridgeOptions) {
    this.bus = opts.bus;
    this.gate = opts.approvalGate;
    this.policy = opts.policy;
    this.humanTimeoutMs = opts.humanTimeoutMs ?? 5 * 60 * 1000;
  }

  /**
   * Evaluate the policy without invoking human approval. Pure function for
   * tests; the full request flow uses {@link request}.
   */
  evaluate(req: CodingCliApprovalRequest, ctx: ApprovalScope = {}): PolicyEvaluation {
    const policy = ctx.policy ?? this.policy;
    const command = req.command ?? req.detail;
    if (req.scope === 'edit') {
      const refusal = this.refuseEdit(req, ctx.workspace);
      if (refusal) return { decision: 'reject', reason: refusal };
    }
    if (policy.allowDangerousSkipPermissions) {
      return { decision: 'auto-approve', reason: 'allowDangerousSkipPermissions=true (operator override)' };
    }
    if (ctx.unattended) {
      return { decision: 'reject', reason: 'an earlier approval request timed out, so nobody is answering' };
    }
    // Git mutations: hard rule, regardless of other config.
    if (req.scope === 'git' || (req.scope !== 'edit' && detectGitMutation(command))) {
      return {
        decision: 'require-human',
        reason: 'git mutation — explicit human approval required (CLAUDE.md hard rule)',
      };
    }
    if (req.scope === 'shell') {
      if (!policy.requireHumanForShell) {
        return { decision: 'auto-approve', reason: 'requireHumanForShell=false' };
      }
      if (policy.autoApproveReadOnly && isReadOnlyCommand(command)) {
        return { decision: 'auto-approve', reason: 'read-only shell command, autoApproveReadOnly=true' };
      }
      return { decision: 'require-human', reason: 'requireHumanForShell=true' };
    }
    if (req.scope === 'edit') {
      if (policy.requireHumanForWrites) {
        return { decision: 'require-human', reason: 'requireHumanForWrites=true' };
      }
      return this.evaluateAutomaticEdit(req, ctx.workspace);
    }
    // Default deny posture — never silently approve what policy cannot classify.
    return { decision: 'require-human', reason: `${req.scope} request, default-deny — operator must classify` };
  }

  /** Edits no one can approve through the CLI, human included. */
  private refuseEdit(req: CodingCliApprovalRequest, workspace?: Workspace): string | null {
    if (!req.path || !workspace) return null;
    const violation = evaluatorWriteViolation(workspace.cwd, req.path);
    if (violation) return violation;
    const target = canonicalize(resolve(workspace.cwd, req.path));
    const scope = workspace.forbiddenScope.find((s) => matchesScope(target, s, workspace.cwd));
    return scope ? `'${req.path}' is in the task's forbidden scope ('${scope}')` : null;
  }

  private evaluateAutomaticEdit(req: CodingCliApprovalRequest, workspace?: Workspace): PolicyEvaluation {
    if (!req.path || !workspace) {
      return { decision: 'require-human', reason: 'the file this edit changes is unknown' };
    }
    const target = canonicalize(resolve(workspace.cwd, req.path));
    const root = canonicalize(resolve(workspace.cwd));
    const allowed = workspace.allowedScope.length > 0 ? workspace.allowedScope : ['.'];
    if (!isWithin(target, root) || !allowed.some((s) => matchesScope(target, s, workspace.cwd))) {
      return { decision: 'require-human', reason: `'${req.path}' is outside the task's scope` };
    }
    if (TOOL_CONFIG.test(relative(root, target).split(sep).join('/'))) {
      return { decision: 'require-human', reason: `'${req.path}' configures git, CI or the CLI itself` };
    }
    return { decision: 'auto-approve', reason: 'edit inside the task scope, requireHumanForWrites=false' };
  }

  /**
   * End-to-end approval flow. Emits `coding-cli:approval_required`,
   * resolves via policy or human, emits `coding-cli:approval_resolved`.
   */
  async request(ctx: ApprovalBridgeContext, req: CodingCliApprovalRequest): Promise<ApprovalResolution> {
    const policy = this.evaluate(req, ctx);
    const base: CodingCliEventBase = {
      taskId: ctx.taskId,
      sessionId: ctx.sessionId,
      codingCliSessionId: ctx.codingCliSessionId,
      providerId: ctx.providerId,
      state: ctx.state,
      ts: Date.now(),
    };

    this.bus.emit('coding-cli:approval_required', {
      ...base,
      requestId: req.requestId,
      scope: req.scope,
      summary: req.summary,
      detail: req.detail,
      policyDecision: policy.decision,
      policyReason: policy.reason,
    });

    if (policy.decision === 'auto-approve') {
      const decidedAt = Date.now();
      const resolution: ApprovalResolution = {
        decision: 'approved',
        decidedBy: 'policy',
        decidedAt,
        reason: policy.reason,
        policy,
      };
      this.bus.emit('coding-cli:approval_resolved', {
        ...base,
        ts: decidedAt,
        requestId: req.requestId,
        decision: 'approved',
        decidedBy: 'policy',
        decidedAt,
        reason: policy.reason,
      });
      return resolution;
    }

    if (policy.decision === 'reject') {
      const decidedAt = Date.now();
      const resolution: ApprovalResolution = {
        decision: 'rejected',
        decidedBy: 'policy',
        decidedAt,
        reason: policy.reason,
        policy,
      };
      this.bus.emit('coding-cli:approval_resolved', {
        ...base,
        ts: decidedAt,
        requestId: req.requestId,
        decision: 'rejected',
        decidedBy: 'policy',
        decidedAt,
        reason: policy.reason,
      });
      return resolution;
    }

    // require-human path.
    const key = `${ctx.codingCliSessionId}:${req.requestId}`;
    this.active.set(key, { ctx, request: req });
    let timedOut = false;
    const stopListening = this.bus.on('task:approval_resolved', (evt) => {
      if (evt.taskId === this.gateKey(ctx.taskId, req.requestId) && evt.source === 'timeout') timedOut = true;
    });
    try {
      const decision = await this.requestHumanApproval(ctx, req);
      const decidedAt = Date.now();
      const sessionEnded = !this.active.has(key);
      const decidedBy: ApprovalResolution['decidedBy'] = timedOut ? 'timeout' : sessionEnded ? 'policy' : 'human';
      const reason = timedOut
        ? 'nobody answered the approval request in time'
        : sessionEnded
          ? 'the CLI session ended before anyone answered'
          : `human ${decision}`;
      const resolution: ApprovalResolution = { decision, decidedBy, decidedAt, reason, policy };
      this.bus.emit('coding-cli:approval_resolved', {
        ...base,
        ts: decidedAt,
        requestId: req.requestId,
        decision,
        decidedBy,
        decidedAt,
        reason: resolution.reason,
      });
      return resolution;
    } finally {
      stopListening();
      this.active.delete(key);
    }
  }

  /** Resolve a pending approval (called by API or TUI). */
  resolveExternal(taskId: string, requestId: string, decision: ApprovalDecision): boolean {
    return this.gate.resolve(this.gateKey(taskId, requestId), decision);
  }

  /** Active pending approvals — for the API's pending list. */
  listPending(): Array<{ ctx: ApprovalBridgeContext; request: CodingCliApprovalRequest }> {
    return [...this.active.values()];
  }

  /** Cancel all pending approvals for a session (auto-reject). */
  cancelPendingForSession(codingCliSessionId: string): number {
    let count = 0;
    for (const [key, value] of this.active.entries()) {
      if (value.ctx.codingCliSessionId === codingCliSessionId) {
        this.gate.resolve(this.gateKey(value.ctx.taskId, value.request.requestId), 'rejected');
        this.active.delete(key);
        count += 1;
      }
    }
    return count;
  }

  private async requestHumanApproval(
    ctx: ApprovalBridgeContext,
    req: CodingCliApprovalRequest,
  ): Promise<ApprovalDecision> {
    const key = this.gateKey(ctx.taskId, req.requestId);
    return this.gate.requestApproval(
      key,
      this.scoreScope(req.scope),
      `[${ctx.providerId}] ${req.scope}: ${req.summary}\n\n${req.detail}`,
    );
  }

  private gateKey(taskId: string, requestId: string): string {
    return `coding-cli/${taskId}/${requestId}`;
  }

  private scoreScope(scope: CodingCliApprovalRequest['scope']): number {
    switch (scope) {
      case 'git':
        return 0.95;
      case 'shell':
        return 0.7;
      case 'edit':
        return 0.5;
      case 'tool':
        return 0.4;
      case 'unknown':
        return 0.6;
    }
  }
}
