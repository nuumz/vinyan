/**
 * Verification — Vinyan's deterministic check on a CLI's "done" claim.
 *
 * Checks (A1, A3), in order:
 *   1. Evaluator boundary: the CLI must not have changed what judges it.
 *      Altered files are put back before anything below runs.
 *   2. Git reality: what the CLI claimed vs what changed since `prepare()`.
 *   3. Oracle gate: the same oracles a Worker's mutations go through, on the
 *      files that ACTUALLY changed (not the claimed list).
 *   4. Tests: the project's own test command, resolved before the CLI ran.
 *   5. Goal alignment, when an oracle is provided.
 *
 * Checks 3 and 4 are skipped when nothing changed (e.g. an analysis task).
 *
 * A CLI that reports it did NOT finish is taken at its word: with nothing
 * changed, every check above would otherwise pass and read as "completed".
 *
 * The verifier never trusts the CLI's self-report. `predictionError` is
 * recorded explicitly when the CLI claimed pass but the deterministic
 * verdict is fail (A7: prediction error as learning signal).
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'bun';
import { type GateRequest, type GateVerdict, runGate } from '../../gate/gate.ts';
import { clearTscCache } from '../../oracle/type/type-verifier.ts';
import { type BoundaryRestoration, EvaluatorSnapshot } from '../evaluator-boundary.ts';
import { createStagedWorkspace, type StagedWorkspace } from '../verification-staging.ts';
import type { CodingCliResult, CodingCliVerificationOutcome } from './types.ts';

export interface TestCommand {
  bin: string;
  args: string[];
  timeoutMs?: number;
}

export interface VerifierOptions {
  cwd: string;
  /** When set, run this command (argv form) and parse pass/fail counters. */
  testCommand?: TestCommand;
  /** When set, run Vinyan's oracle gate on every changed file. */
  gate?: (request: GateRequest) => Promise<GateVerdict>;
  /** Plug-in oracle: receives changed files, returns verdict. */
  goalAlignmentOracle?: (changedFiles: string[]) => Promise<{ ok: boolean; detail?: string }>;
  /** Skip git diff check (e.g., not a git repo). Default: false. */
  skipGitDiffCheck?: boolean;
}

type Verdict = CodingCliVerificationOutcome['oracleVerdicts'][number];

/** Files that differ from commit `base`: path → content hash, null when deleted. */
interface GitState {
  base: string;
  files: Map<string, string | null>;
}

/** Oracles to run when the project's full test command already covers `test`. */
const NON_TEST_ORACLES: NonNullable<GateRequest['verificationHint']>['oracles'] = [
  'ast',
  'type',
  'dep',
  'lint',
  'goal-alignment',
];

/** `partial` is not here: it is also what a synthesized claim carries. */
const UNFINISHED: ReadonlySet<CodingCliResult['status']> = new Set(['failed', 'blocked', 'needs_approval']);

const DEFAULT_TEST_TIMEOUT_MS = 5 * 60 * 1000;

export class CodingCliVerifier {
  private boundary?: EvaluatorSnapshot;
  private gitBaseline?: GitState;
  private baselineTree?: StagedWorkspace;
  private label = 'unlabelled';

  constructor(private readonly opts: VerifierOptions) {}

  /**
   * Record the workspace as it is BEFORE the CLI runs, so pre-existing edits
   * and pre-existing type errors are not attributed to the CLI.
   */
  async prepare(label: string): Promise<void> {
    this.label = label;
    this.boundary = EvaluatorSnapshot.capture(this.opts.cwd);
    if (this.opts.skipGitDiffCheck) return;
    const state = await this.readGitState();
    if (typeof state === 'string') return; // not a repo — verify() reports it
    this.gitBaseline = state;
    if (this.opts.gate && fs.existsSync(path.join(this.opts.cwd, 'tsconfig.json'))) {
      try {
        this.baselineTree = createStagedWorkspace(this.opts.cwd, []);
      } catch (err) {
        // A9: type verdicts fall back to the changed files only.
        console.warn(`[vinyan] coding-cli baseline staging failed: ${(err as Error).message}`);
      }
    }
  }

  /** The CLI produced nothing to verify: still undo evaluator edits and clean up. */
  abandon(): BoundaryRestoration {
    this.dispose();
    return this.restoreBoundary();
  }

  async verify(claim: CodingCliResult): Promise<CodingCliVerificationOutcome> {
    try {
      return await this.runChecks(claim);
    } finally {
      this.dispose();
    }
  }

  private dispose(): void {
    this.baselineTree?.cleanup();
    this.baselineTree = undefined;
  }

  private async runChecks(claim: CodingCliResult): Promise<CodingCliVerificationOutcome> {
    const oracleVerdicts: Verdict[] = [];
    let testResults: CodingCliVerificationOutcome['testResults'] | undefined;
    let independentEvidence = false;

    // 1. Evaluator boundary. Nothing after this is meaningful if it was crossed.
    const crossed = describeRestoration(this.restoreBoundary());
    if (crossed) {
      oracleVerdicts.push(crossed);
      return this.conclude(claim, oracleVerdicts, testResults, independentEvidence);
    }

    let unfinished: string | undefined;
    if (UNFINISHED.has(claim.status)) {
      unfinished = [`CLI reported '${claim.status}'`, ...claim.blockers].join('; ');
      oracleVerdicts.push({ name: 'cli-status', ok: false, detail: unfinished });
    }

    // 2. Git reality.
    let changed = claim.changedFiles.map((p) => this.relativize(p));
    if (!this.opts.skipGitDiffCheck) {
      const git = await this.checkGitDiff(changed);
      oracleVerdicts.push(git.verdict);
      if (git.changed) changed = git.changed;
    }

    if (changed.length > 0) {
      // 3. Oracle gate.
      if (this.opts.gate) {
        const gated = await this.runGateOn(changed, this.opts.gate);
        oracleVerdicts.push(...gated.verdicts);
        independentEvidence ||= gated.evidence;
      }
      // 4. Tests.
      if (this.opts.testCommand) {
        const test = await this.runTestCommand(this.opts.testCommand);
        testResults = test.results;
        independentEvidence = true;
        oracleVerdicts.push({ name: 'test', ok: test.ok, detail: test.detail });
        // The suite just executed code the CLI may have written.
        const crossedByTests = describeRestoration(this.restoreBoundary());
        if (crossedByTests) oracleVerdicts.push(crossedByTests);
      }
    }

    // 5. Goal alignment, if configured.
    if (this.opts.goalAlignmentOracle) {
      independentEvidence = true;
      try {
        const verdict = await this.opts.goalAlignmentOracle(claim.changedFiles);
        oracleVerdicts.push({ name: 'goal-alignment', ok: verdict.ok, detail: verdict.detail });
      } catch (err) {
        oracleVerdicts.push({ name: 'goal-alignment', ok: false, detail: (err as Error).message });
      }
    }

    const outcome = this.conclude(claim, oracleVerdicts, testResults, independentEvidence || changed.length === 0);
    // The CLI's own account of what stopped it is more useful than the name of a check.
    return unfinished ? { ...outcome, reason: unfinished } : outcome;
  }

  private conclude(
    claim: CodingCliResult,
    oracleVerdicts: Verdict[],
    testResults: CodingCliVerificationOutcome['testResults'] | undefined,
    evidenceSufficient: boolean,
  ): CodingCliVerificationOutcome {
    const failed = oracleVerdicts.filter((v) => !v.ok).map((v) => v.name);
    const passed = failed.length === 0;
    const predictionError = claim.verification.claimedPassed && !passed;
    let reason: string | undefined;
    if (predictionError) {
      reason = `CLI self-reported pass but Vinyan verification failed (${failed.join(', ')})`;
    } else if (!passed) {
      reason = `verification failed (${failed.join(', ')})`;
    } else if (!evidenceSufficient) {
      // A2: accepting is not the same as having checked.
      reason = 'accepted without independent evidence: no oracle or test command applied to this change';
    }
    return { passed, oracleVerdicts, testResults, predictionError, reason };
  }

  private restoreBoundary(): BoundaryRestoration {
    return this.boundary?.restore(this.label) ?? { paths: [], quarantineDir: null };
  }

  private relativize(p: string): string {
    return path.relative(this.opts.cwd, path.resolve(this.opts.cwd, p));
  }

  // ── Git reality ─────────────────────────────────────────────────────────

  private async checkGitDiff(claimedPaths: string[]): Promise<{ verdict: Verdict; changed?: string[] }> {
    const now = await this.readGitState(this.gitBaseline?.base);
    if (typeof now === 'string') return { verdict: { name: 'git-diff', ok: false, detail: now } };
    const before = this.gitBaseline?.files ?? new Map<string, string | null>();

    // A path missing from a state is identical to the base commit.
    const changed = [...new Set([...before.keys(), ...now.files.keys()])]
      .filter((p) => before.has(p) !== now.files.has(p) || before.get(p) !== now.files.get(p))
      .sort();
    const claimed = new Set(claimedPaths);

    // Claimed change that git does not show AND does not exist on disk.
    const phantomClaims = [...claimed].filter(
      (c) => !changed.includes(c) && !fs.existsSync(path.resolve(this.opts.cwd, c)),
    );
    // Changes on disk the CLI didn't disclose.
    const silentEdits = changed.filter((c) => !claimed.has(c));

    if (phantomClaims.length > 0) {
      return {
        verdict: { name: 'git-diff', ok: false, detail: `phantom file claims: ${phantomClaims.join(', ')}` },
        changed,
      };
    }
    if (silentEdits.length > 0) {
      return {
        verdict: { name: 'git-diff', ok: false, detail: `undisclosed edits: ${silentEdits.join(', ')}` },
        changed,
      };
    }
    return { verdict: { name: 'git-diff', ok: true }, changed };
  }

  /**
   * Everything that differs from `base` (default: HEAD), committed or not.
   * Comparing with a fixed commit keeps work visible if the CLI commits it.
   * Returns an error string when git cannot answer.
   */
  private async readGitState(base?: string): Promise<GitState | string> {
    let resolved = base;
    if (!resolved) {
      const head = await this.runGit(['rev-parse', '--verify', '--quiet', 'HEAD']);
      // No commits yet: compare with the empty tree.
      const ref = head.exitCode === 0 ? head : await this.runGit(['hash-object', '-t', 'tree', '/dev/null']);
      resolved = ref.stdout.trim();
    }
    const tracked = await this.runGit(['diff', '--name-only', '--no-renames', '--relative', '-z', resolved]);
    const untracked = await this.runGit(['ls-files', '--others', '--exclude-standard', '-z']);
    for (const result of [tracked, untracked]) {
      if (result.exitCode !== 0) return `git status failed: ${result.stderr.trim()}`;
    }
    const files = new Map<string, string | null>();
    for (const file of `${tracked.stdout}${untracked.stdout}`.split('\0')) {
      if (!file || file.startsWith('.vinyan/')) continue; // Vinyan's own runtime data
      files.set(file, hashPath(path.join(this.opts.cwd, file)));
    }
    return { base: resolved, files };
  }

  // ── Oracle gate ─────────────────────────────────────────────────────────

  private async runGateOn(
    changed: string[],
    gate: NonNullable<VerifierOptions['gate']>,
  ): Promise<{ verdicts: Verdict[]; evidence: boolean }> {
    // The type oracle reuses a tsc run for 5s; that run may predate the CLI's edits.
    clearTscCache();
    let evidence = false;
    const verdicts = await Promise.all(
      changed.map(async (file): Promise<Verdict | null> => {
        const name = `oracle-gate:${file}`;
        const content = readText(path.join(this.opts.cwd, file));
        if (content === null) return null; // deleted or not text
        try {
          const verdict = await gate({
            tool: 'write_file',
            params: { file_path: file, content, workspace: this.opts.cwd },
            session_id: `coding-cli-${this.label.replace(/[^\w.-]/g, '_')}`,
            ...(this.baselineTree ? { baselineWorkspace: this.baselineTree.path } : {}),
            ...(this.opts.testCommand ? { verificationHint: { oracles: NON_TEST_ORACLES } } : {}),
          });
          const results = Object.entries(verdict.oracle_results);
          const abstained = Object.keys(verdict.oracle_abstentions ?? {});
          // `dep` only reports blast radius; it says nothing about correctness.
          if (results.some(([oracle]) => oracle !== 'dep')) evidence = true;
          const detail = [
            ...results.map(([oracle, v]) => `${oracle}=${v.verified ? 'pass' : 'fail'}`),
            ...abstained.map((oracle) => `${oracle}=abstained`),
            ...verdict.reasons,
          ].join('; ');
          return { name, ok: verdict.decision !== 'block', detail };
        } catch (err) {
          // A gate that cannot run has not verified anything.
          return { name, ok: false, detail: `oracle gate crashed: ${(err as Error).message}` };
        }
      }),
    );
    return { verdicts: verdicts.filter((v): v is Verdict => v !== null), evidence };
  }

  // ── Subprocesses ────────────────────────────────────────────────────────

  private async runTestCommand(command: TestCommand): Promise<{
    ok: boolean;
    detail: string;
    results?: CodingCliVerificationOutcome['testResults'];
  }> {
    const timeoutMs = command.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
    try {
      const localBin = path.join(this.opts.cwd, 'node_modules', '.bin');
      const proc = spawn({
        cmd: [command.bin, ...command.args],
        cwd: this.opts.cwd,
        env: minimalEnv(localBin),
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        // Own process group, so a timeout also stops what the shell started.
        detached: true,
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-proc.pid, 'SIGKILL');
        } catch {
          proc.kill('SIGKILL');
        }
      }, timeoutMs);
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      const exit = await proc.exited;
      clearTimeout(timer);
      const output = `${stdout.slice(-2048)}\n${stderr.slice(-2048)}`;
      return {
        ok: exit === 0 && !timedOut,
        detail: timedOut ? `test command timed out after ${timeoutMs}ms\n${output}` : output,
        results: parseTestCounts(`${stdout}\n${stderr}`),
      };
    } catch (err) {
      return { ok: false, detail: `test command crashed: ${(err as Error).message}` };
    }
  }

  private async runGit(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    try {
      const proc = spawn({
        // fsmonitor is a repo-configurable hook command; never run it here.
        cmd: ['git', '-c', 'core.fsmonitor=false', ...args],
        cwd: this.opts.cwd,
        env: minimalEnv(),
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      const exitCode = await proc.exited;
      return { exitCode, stdout, stderr };
    } catch (err) {
      return { exitCode: -1, stdout: '', stderr: (err as Error).message };
    }
  }
}

/** The verifier every CLI Delegate run gets unless the caller supplies one. */
export function createDefaultVerifier(cwd: string): CodingCliVerifier {
  return new CodingCliVerifier({ cwd, gate: runGate, testCommand: detectTestCommand(cwd) });
}

/**
 * The project's own test command, or undefined when it declares none.
 *
 * Resolved before the CLI runs. A package.json script is captured as text, so
 * rewriting `scripts.test` afterwards does not change what Vinyan runs.
 */
export function detectTestCommand(cwd: string): TestCommand | undefined {
  const read = (file: string): string | null => readText(path.join(cwd, file));

  const packageJson = read('package.json');
  if (packageJson) {
    try {
      const script = (JSON.parse(packageJson) as { scripts?: { test?: unknown } }).scripts?.test;
      if (typeof script === 'string' && script.trim() && !script.includes('no test specified')) {
        return { bin: 'sh', args: ['-c', script] };
      }
    } catch {
      // Malformed package.json — fall through to the other ecosystems.
    }
  }
  if (read('Cargo.toml') !== null) return { bin: 'cargo', args: ['test'] };
  if (read('go.mod') !== null) return { bin: 'go', args: ['test', './...'] };
  if (read('pytest.ini') !== null || read('pyproject.toml')?.includes('[tool.pytest')) {
    return { bin: 'python', args: ['-m', 'pytest'] };
  }
  return undefined;
}

function describeRestoration(restoration: BoundaryRestoration): Verdict | null {
  if (restoration.paths.length === 0) return null;
  const kept = restoration.quarantineDir ? `; the altered versions are in ${restoration.quarantineDir}` : '';
  return {
    name: 'evaluator-boundary',
    ok: false,
    detail: `changed files that judge this work, now restored: ${restoration.paths.join(', ')}${kept}`,
  };
}

/** Only what tools need to run — never provider keys, since tests are untrusted code. */
function minimalEnv(extraPath?: string): Record<string, string> {
  const env: Record<string, string> = {};
  const searchPath = [extraPath, process.env.PATH].filter(Boolean).join(path.delimiter);
  if (searchPath) env.PATH = searchPath;
  if (process.env.HOME) env.HOME = process.env.HOME;
  return env;
}

function readText(absPath: string): string | null {
  try {
    const content = fs.readFileSync(absPath, 'utf-8');
    return content.includes('\0') ? null : content;
  } catch {
    return null;
  }
}

function hashPath(absPath: string): string | null {
  try {
    const stat = fs.lstatSync(absPath);
    if (stat.isDirectory()) return 'directory'; // submodule
    const content = stat.isSymbolicLink() ? fs.readlinkSync(absPath) : fs.readFileSync(absPath);
    return createHash('sha256').update(content).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Best-effort test-count parser for common runners. Recognized formats:
 *   - bun: "Tests: passed N, failed N"
 *   - jest: "Tests: N passed, N failed, N skipped, N total"
 *   - pytest: "X passed, Y failed, Z skipped"
 *   - vitest: similar to jest
 */
function parseTestCounts(text: string): { passed: number; failed: number; skipped: number } {
  const counts = { passed: 0, failed: 0, skipped: 0 };
  const passed = text.match(/(\d+)\s+passed/i);
  const failed = text.match(/(\d+)\s+(failed|failures?)/i);
  const skipped = text.match(/(\d+)\s+(skipped|skips?)/i);
  if (passed && passed[1] !== undefined) counts.passed = parseInt(passed[1], 10);
  if (failed && failed[1] !== undefined) counts.failed = parseInt(failed[1], 10);
  if (skipped && skipped[1] !== undefined) counts.skipped = parseInt(skipped[1], 10);
  return counts;
}
