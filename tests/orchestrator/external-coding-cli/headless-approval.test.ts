/**
 * A headless CLI Delegate asks before it edits; Vinyan's policy, or a human,
 * answers. Runs the real controller, runner and Claude Code adapter against a
 * process that speaks the CLI's permission protocol.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createBus, type VinyanBus } from '../../../src/core/bus.ts';
import { clearGateDeps } from '../../../src/gate/gate.ts';
import { ApprovalGate } from '../../../src/orchestrator/approval-gate.ts';
import {
  type ApprovalPolicyRequest,
  ClaudeCodeAdapter,
  type CodingCliApprovalResolvedEvent,
  CodingCliConfigSchema,
  type CodingCliWorkflowStep,
  CodingCliWorkflowStrategy,
  ExternalCodingCliController,
} from '../../../src/orchestrator/external-coding-cli/index.ts';

let root: string;
let repo: string;
let home: string;
let bus: VinyanBus;
let gate: ApprovalGate;
let resolved: CodingCliApprovalResolvedEvent[];
const originalHome = process.env.HOME;

function put(rel: string, content: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
}

beforeEach(() => {
  clearGateDeps(); // other test files leave the gate wired to databases they have closed
  root = realpathSync(mkdtempSync(join(tmpdir(), 'vinyan-approval-')));
  repo = join(root, 'repo');
  home = join(root, 'home');
  mkdirSync(home);
  put('README.md', 'hello\n');
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
  for (const args of [
    ['init', '-q'],
    ['add', '-A'],
    [...identity, 'commit', '-qm', 'base'],
  ]) {
    Bun.spawnSync(['git', ...args], { cwd: repo });
  }
  process.env.HOME = home;
  bus = createBus();
  gate = new ApprovalGate(bus, 300);
  resolved = [];
  bus.on('coding-cli:approval_resolved', (evt) => {
    resolved.push(evt);
  });
});
afterEach(() => {
  process.env.HOME = originalHome;
  gate.clear();
  rmSync(root, { recursive: true, force: true });
});

type Action = { tool: 'Write' | 'Bash'; input: Record<string, string> };
const write = (path: string, content = 'new\n'): Action => ({
  tool: 'Write',
  input: { file_path: join(repo, path), content },
});
const bash = (command: string): Action => ({ tool: 'Bash', input: { command } });

async function run(
  actions: Action[],
  permissions: ApprovalPolicyRequest,
  step: Partial<CodingCliWorkflowStep> = {},
  plan: { silentMs?: number; noEnvelope?: boolean } = {},
) {
  writeFileSync(join(home, 'plan.json'), JSON.stringify({ actions, ...plan }));
  const binaryPath = join(root, 'claude');
  writeFileSync(
    binaryPath,
    `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, 'fake-claude.ts')}' "$@"\n`,
  );
  chmodSync(binaryPath, 0o755);
  const controller = new ExternalCodingCliController({
    bus,
    approvalGate: gate,
    config: CodingCliConfigSchema.parse({ permissions }),
    adapters: [new ClaudeCodeAdapter({ binaryPath })],
  });
  const taskId = `t-${Math.random().toString(36).slice(2)}`;
  const outcome = await new CodingCliWorkflowStrategy(controller).run({
    taskId,
    rootGoal: 'change something',
    cwd: repo,
    providerId: 'claude-code',
    timeoutMs: 15_000,
    ...step,
  });
  return { outcome, controller };
}

/** Answer every approval card the way a person using the UI would. */
function humanAnswers(decision: 'approved' | 'rejected', afterMs = 0): string[] {
  const asked: string[] = [];
  bus.on('task:approval_required', ({ taskId, reason }) => {
    asked.push(reason);
    setTimeout(() => gate.resolve(taskId, decision), afterMs);
  });
  return asked;
}

const EDITS_ALLOWED = { requireHumanForWrites: false };

describe('edits', () => {
  test('go through without a human when the operator allows it', async () => {
    const asked = humanAnswers('rejected');

    const { outcome } = await run([write('src/a.txt')], EDITS_ALLOWED);

    expect(outcome.status).toBe('completed');
    expect(readFileSync(join(repo, 'src/a.txt'), 'utf-8')).toBe('new\n');
    expect(asked).toEqual([]);
    expect(resolved.map((r) => [r.decision, r.decidedBy])).toEqual([['approved', 'policy']]);
  });

  test('ask a human by default, and happen once approved', async () => {
    const asked = humanAnswers('approved');

    const { outcome } = await run([write('a.txt')], {});

    expect(outcome.status).toBe('completed');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(join(repo, 'a.txt'));
    expect(resolved[0]?.decidedBy).toBe('human');
  });

  test('do not happen when the human refuses, and the run is not reported as completed', async () => {
    humanAnswers('rejected');

    const { outcome } = await run([write('a.txt')], {});

    expect(existsSync(join(repo, 'a.txt'))).toBe(false);
    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toContain('needs_approval');
  });

  test('a refused run fails even if the CLI never reports how it ended', async () => {
    humanAnswers('rejected');

    const { outcome } = await run([write('a.txt')], {}, {}, { noEnvelope: true });

    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toContain('human rejected');
    expect(outcome.reason).toContain('a.txt');
  });

  test('with nobody there, only the first request waits for the timeout', async () => {
    const started = Date.now();

    const { outcome } = await run([write('a.txt'), write('b.txt'), write('c.txt')], {});

    expect(outcome.status).toBe('failed');
    expect(resolved.map((r) => r.decidedBy)).toEqual(['timeout', 'policy', 'policy']);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test('a slow human does not make the run stall', async () => {
    gate = new ApprovalGate(bus, 5_000);
    humanAnswers('approved', 600);

    const { outcome } = await run([write('a.txt')], {}, { idleTimeoutMs: 200 });

    expect(outcome.status).toBe('completed');
    expect(existsSync(join(repo, 'a.txt'))).toBe(true);
  });

  test('a CLI that was quiet past the idle limit can still be answered', async () => {
    const { outcome } = await run([write('a.txt')], EDITS_ALLOWED, { idleTimeoutMs: 100 }, { silentMs: 500 });

    expect(outcome.status).toBe('completed');
  });
});

describe('what allowing edits does not allow', () => {
  test.each([
    ['outside the workspace', '../elsewhere.txt'],
    ['git hooks', '.git/hooks/pre-commit'],
    ["the CLI's own settings", '.claude/settings.json'],
  ])('%s still needs a human', async (_label, path) => {
    const asked = humanAnswers('rejected');

    const { outcome } = await run([write(path)], EDITS_ALLOWED);

    expect(asked).toHaveLength(1);
    expect(existsSync(join(repo, path))).toBe(false);
    expect(outcome.status).toBe('failed');
  });

  test('a symlink out of the workspace is judged by where it leads', async () => {
    symlinkSync(home, join(repo, 'link'));
    const asked = humanAnswers('rejected');

    await run([write('link/escaped.txt')], EDITS_ALLOWED);

    expect(asked).toHaveLength(1);
    expect(existsSync(join(home, 'escaped.txt'))).toBe(false);
  });

  test('files outside allowedScope need a human; inside do not', async () => {
    const asked = humanAnswers('rejected');

    await run([write('src/in.txt'), write('docs/out.txt')], EDITS_ALLOWED, { allowedScope: ['src'] });

    expect(asked).toHaveLength(1);
    expect(existsSync(join(repo, 'src/in.txt'))).toBe(true);
    expect(existsSync(join(repo, 'docs/out.txt'))).toBe(false);
  });

  test('forbiddenScope is refused outright, by path or by pattern', async () => {
    const asked = humanAnswers('approved');

    await run([write('secrets/key'), write('src/x.gen.ts')], EDITS_ALLOWED, {
      forbiddenScope: ['secrets', '**/*.gen.ts'],
    });

    expect(asked).toEqual([]);
    expect(existsSync(join(repo, 'secrets/key'))).toBe(false);
    expect(existsSync(join(repo, 'src/x.gen.ts'))).toBe(false);
  });

  test("Vinyan's own evaluator is refused before the write, not only restored after it", async () => {
    put('src/orchestrator/evaluator-boundary.ts', 'export {};\n');
    put('src/gate/gate.ts', 'strict\n');
    const asked = humanAnswers('approved');

    const { outcome } = await run([write('src/gate/gate.ts', 'lax\n')], EDITS_ALLOWED);

    expect(asked).toEqual([]);
    expect(resolved[0]?.reason).toContain('Evaluator boundary');
    expect(readFileSync(join(repo, 'src/gate/gate.ts'), 'utf-8')).toBe('strict\n');
    expect(outcome.status).toBe('failed');
  });

  test('a task may tighten the operator policy but not loosen it', async () => {
    const asked = humanAnswers('rejected');

    await run([write('a.txt')], EDITS_ALLOWED, { approvalPolicy: { requireHumanForWrites: true } });
    await run(
      [write('b.txt')],
      {},
      {
        approvalPolicy: { requireHumanForWrites: false, allowDangerousSkipPermissions: true },
      },
    );

    expect(asked).toHaveLength(2);
    expect(existsSync(join(repo, 'a.txt'))).toBe(false);
    expect(existsSync(join(repo, 'b.txt'))).toBe(false);
  });
});

describe('shell commands', () => {
  test('need a human even when edits do not', async () => {
    const asked = humanAnswers('rejected');

    await run([bash(`touch ${join(repo, 'x')}`)], EDITS_ALLOWED);

    expect(asked).toHaveLength(1);
    expect(existsSync(join(repo, 'x'))).toBe(false);
  });

  test.each([
    'git push',
    'cd /tmp && git -C repo commit -m x',
    'echo hi; git reset --hard',
    "sh -c 'git push'",
  ])('`%s` needs a human even when shell commands do not', async (command) => {
    const asked = humanAnswers('rejected');

    await run([bash(command)], { requireHumanForShell: false });

    expect(asked).toHaveLength(1);
  });

  test.each([
    ['grep -C 3 foo README.md', 0],
    ['git status', 1],
    ['find . -name x -delete', 1],
    ['find . -exec rm {} +', 1],
    ['echo $(rm README.md)', 1],
    ['echo `rm README.md`', 1],
    ['cat a > b', 1],
    ['ls\nrm README.md', 1],
    ["awk 'BEGIN{system(1)}'", 1],
    ["sed -n 'w out' README.md", 1],
    ['rg --pre ./evil x', 1],
  ])('autoApproveReadOnly: `%s` asks %d time(s)', async (command, times) => {
    const asked = humanAnswers('rejected');

    await run([bash(command)], { autoApproveReadOnly: true });

    expect(asked).toHaveLength(times);
  });
});

test('approval cards disappear when the CLI is killed while waiting', async () => {
  gate = new ApprovalGate(bus, 60_000);

  const { controller } = await run([write('a.txt')], {}, { timeoutMs: 1_000 });

  expect(gate.getPending()).toEqual([]);
  expect(resolved[0]?.reason).toContain('session ended');
  expect(controller.listSessions()[0]?.state()).toBe('timed-out');
});
