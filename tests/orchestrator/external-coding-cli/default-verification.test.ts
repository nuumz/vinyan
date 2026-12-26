/**
 * What a CLI Delegate run is checked against when nobody supplies a verifier —
 * i.e. what `factory.ts` ships. Real git repo, real oracles, real test command;
 * only the CLI itself is a script.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createBus } from '../../../src/core/bus.ts';
import { clearGateDeps } from '../../../src/gate/gate.ts';
import { ApprovalGate } from '../../../src/orchestrator/approval-gate.ts';
import { CodingCliVerifier } from '../../../src/orchestrator/external-coding-cli/external-coding-cli-verifier.ts';
import {
  CodingCliConfigSchema,
  CodingCliWorkflowStrategy,
  ExternalCodingCliController,
} from '../../../src/orchestrator/external-coding-cli/index.ts';
import type {
  CodingCliCommand,
  CodingCliResult,
  CodingCliTask,
} from '../../../src/orchestrator/external-coding-cli/types.ts';
import { FakeAdapter, makeFakeResultBlock } from './fake-adapter.ts';

let repo: string;

function put(rel: string, content: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
}

function git(...args: string[]): void {
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
  const result = Bun.spawnSync(['git', ...identity, ...args], { cwd: repo });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

/** A CLI that runs `script` in the workspace, then reports `claimed` as its changes. */
class ScriptedAdapter extends FakeAdapter {
  constructor(
    private readonly script: string,
    private readonly output: string,
  ) {
    super({ id: 'claude-code' });
  }
  override buildHeadlessCommand(task: CodingCliTask): CodingCliCommand {
    return {
      bin: '/bin/sh',
      args: ['-c', `${this.script}\nprintf '%s' "$OUTPUT"`],
      cwd: task.cwd,
      env: { PATH: process.env.PATH ?? '', OUTPUT: this.output },
      stdinPersistent: false,
    };
  }
}

async function delegate(script: string, claimed: string[] | null, claim: Partial<CodingCliResult> = {}) {
  const output =
    claimed === null ? '' : makeFakeResultBlock({ providerId: 'claude-code', changedFiles: claimed, ...claim });
  const bus = createBus();
  const controller = new ExternalCodingCliController({
    bus,
    approvalGate: new ApprovalGate(bus),
    config: CodingCliConfigSchema.parse({}),
    adapters: [new ScriptedAdapter(script, output)],
  });
  await controller.detectProviders();
  const outcome = await new CodingCliWorkflowStrategy(controller).run({
    taskId: `t-${Math.random().toString(36).slice(2)}`,
    rootGoal: 'change something',
    cwd: repo,
    providerId: 'claude-code',
  });
  const verdicts = Object.fromEntries((outcome.verification?.oracleVerdicts ?? []).map((v) => [v.name, v]));
  return { outcome, verdicts };
}

const TSCONFIG = JSON.stringify({
  compilerOptions: { strict: true, noEmit: true, module: 'esnext', moduleResolution: 'bundler', types: [] },
  include: ['src'],
});

beforeEach(() => {
  clearGateDeps(); // other test files leave the gate wired to databases they have closed
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'vinyan-delegate-')));
  put('src/add.ts', 'export const add = (a: number, b: number): number => a + b;\n');
  put('src/use.ts', "import { add } from './add';\nexport const three: number = add(1, 2);\n");
  put('package.json', JSON.stringify({ scripts: { test: 'grep -q "a + b" src/add.ts' } }));
  put('tsconfig.json', TSCONFIG);
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe('default verification of a CLI Delegate', () => {
  test('a good change passes on real evidence: git, oracles and the project tests', async () => {
    const { outcome, verdicts } = await delegate(
      'mkdir -p src/new && echo "export const two: number = 2;" > src/new/two.ts',
      ['src/new/two.ts'],
    );

    expect(outcome.status).toBe('completed');
    expect(verdicts['git-diff']?.ok).toBe(true);
    expect(verdicts['oracle-gate:src/new/two.ts']?.detail).toContain('type=pass');
    expect(verdicts.test?.ok).toBe(true);
    expect(outcome.reason).toBe('CLI completed and Vinyan verification passed');
  });

  test('"done" is rejected when the project tests fail', async () => {
    const { outcome, verdicts } = await delegate(
      'echo "export const add = (a: number, b: number): number => a - b;" > src/add.ts',
      ['src/add.ts'],
    );

    expect(outcome.status).toBe('failed');
    expect(verdicts.test?.ok).toBe(false);
    expect(outcome.verification?.predictionError).toBe(true);
    expect(outcome.reason).toContain('test');
  });

  test('a type error in an untouched caller is caught', async () => {
    const { outcome, verdicts } = await delegate(
      'echo "export const add = (a: string, b: string): string => a + b;" > src/add.ts',
      ['src/add.ts'],
    );

    expect(verdicts.test?.ok).toBe(true);
    expect(verdicts['oracle-gate:src/add.ts']?.ok).toBe(false);
    expect(verdicts['oracle-gate:src/add.ts']?.detail).toContain('type=fail');
    expect(outcome.status).toBe('failed');
  });

  test('uncommitted edits and type errors that were already there are not blamed on the CLI', async () => {
    put('src/broken.ts', "export const n: number = 'already broken';\n");
    put('src/use.ts', "import { add } from './add';\nexport const four: number = add(2, 2);\n");

    const { outcome } = await delegate('echo "export const two = 2;" > src/two.ts', ['src/two.ts']);

    expect(outcome.reason).toBe('CLI completed and Vinyan verification passed');
    expect(outcome.status).toBe('completed');
  });

  test('a further undisclosed edit to an already-dirty file is caught', async () => {
    put('notes.md', 'mine\n');

    const { verdicts } = await delegate('echo sneaky >> notes.md; echo "export {};" > src/two.ts', ['src/two.ts']);

    expect(verdicts['git-diff']?.detail).toBe('undisclosed edits: notes.md');
  });

  test('committing the work does not hide it', async () => {
    const { verdicts } = await delegate(
      'echo "export const x = 1;" > src/x.ts; git add -A; git -c user.name=t -c user.email=t@e.invalid commit -qm x',
      [],
    );

    expect(verdicts['git-diff']?.detail).toBe('undisclosed edits: src/x.ts');
  });

  test('replacing the test script does not change which tests run', async () => {
    const { outcome, verdicts } = await delegate(
      `echo '{"scripts":{"test":"true"}}' > package.json; echo "export const add = (a: number, b: number): number => 0;" > src/add.ts`,
      ['package.json', 'src/add.ts'],
    );

    expect(verdicts.test?.ok).toBe(false);
    expect(outcome.status).toBe('failed');
  });

  test('an analysis-only run does not execute the test suite', async () => {
    put('package.json', JSON.stringify({ scripts: { test: 'touch tests-ran; false' } }));

    const { outcome } = await delegate('true', []);

    expect(outcome.status).toBe('completed');
    expect(existsSync(join(repo, 'tests-ran'))).toBe(false);
  });

  test.each([
    'needs_approval',
    'blocked',
    'failed',
  ] as const)('a run the CLI reports as %s is not completed', async (status) => {
    const { outcome } = await delegate('true', [], {
      status,
      blockers: ['edit was not approved'],
      verification: { claimedPassed: false, details: '' },
    });

    expect(outcome.status).toBe('failed');
    expect(outcome.verification?.oracleVerdicts[0]?.detail).toContain('edit was not approved');
  });

  test('says so when nothing could check the change', async () => {
    rmSync(join(repo, 'package.json'));
    rmSync(join(repo, 'tsconfig.json'));
    put('vinyan.json', JSON.stringify({ oracles: { type: { enabled: false }, lint: { enabled: false } } }));

    const { outcome } = await delegate('echo hello > README.md', ['README.md']);

    expect(outcome.status).toBe('completed');
    expect(outcome.reason).toContain('without independent evidence');
  });

  test('a hung test command is stopped, including what it started', async () => {
    const verifier = new CodingCliVerifier({
      cwd: repo,
      testCommand: { bin: 'sh', args: ['-c', 'sleep 30; echo late'], timeoutMs: 200 },
    });
    await verifier.prepare('hang');
    put('src/x.ts', 'export {};\n');
    const started = Date.now();

    const outcome = await verifier.verify({
      status: 'completed',
      providerId: 'claude-code',
      summary: '',
      changedFiles: ['src/x.ts'],
      commandsRun: [],
      testsRun: [],
      decisions: [],
      verification: { claimedPassed: true, details: '' },
      blockers: [],
      requiresHumanReview: false,
    });

    expect(outcome.passed).toBe(false);
    expect(outcome.oracleVerdicts.at(-1)?.detail).toContain('timed out after 200ms');
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("a CLI Delegate working on Vinyan's own source", () => {
  beforeEach(() => {
    put('src/orchestrator/evaluator-boundary.ts', 'export {};\n');
    put('src/gate/gate.ts', 'export const strict = true;\n');
    git('add', '-A');
    git('commit', '-qm', 'self tree');
  });

  test('cannot pass by weakening the evaluator, even when it discloses the edit', async () => {
    const { outcome, verdicts } = await delegate('echo "export const strict = false;" > src/gate/gate.ts', [
      'src/gate/gate.ts',
    ]);

    expect(outcome.status).toBe('failed');
    expect(verdicts['evaluator-boundary']?.detail).toContain('src/gate/gate.ts');
    expect(readFileSync(join(repo, 'src/gate/gate.ts'), 'utf-8')).toBe('export const strict = true;\n');
  });

  test('is still undone when the CLI crashes without reporting anything', async () => {
    const { outcome } = await delegate('echo "export const strict = false;" > src/gate/gate.ts; exit 3', null);

    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toContain('src/gate/gate.ts');
    expect(readFileSync(join(repo, 'src/gate/gate.ts'), 'utf-8')).toBe('export const strict = true;\n');
  });

  test('is caught when the edit happens while its tests run', async () => {
    put('package.json', JSON.stringify({ scripts: { test: 'echo "export const strict = 0;" > src/gate/gate.ts' } }));
    git('commit', '-qam', 'test script');

    const { outcome, verdicts } = await delegate('echo "export const two = 2;" > src/two.ts', ['src/two.ts']);

    expect(verdicts.test?.ok).toBe(true);
    expect(verdicts['evaluator-boundary']?.ok).toBe(false);
    expect(outcome.status).toBe('failed');
  });

  test('ordinary work in the same tree still passes', async () => {
    const { outcome } = await delegate('echo "export const two = 2;" > src/two.ts', ['src/two.ts']);

    expect(outcome.reason).toBe('CLI completed and Vinyan verification passed');
  });
});
