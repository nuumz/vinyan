/**
 * Evaluator boundary — the code and config that judge a change must not be
 * writable by the thing being judged (A1, A6).
 *
 * Without this, a Worker or CLI Delegate working on Vinyan's own source could
 * raise its score by editing the scorer instead of improving the work.
 *
 * Two layers, both rule-based (A3):
 *   - `evaluatorWriteViolation` refuses a write BEFORE it happens. Used where
 *     Vinyan controls the write: artifact commit and the file/shell tools.
 *   - `EvaluatorSnapshot` detects and undoes a write AFTER it happened. Used
 *     for CLI Delegates, which write to the live workspace themselves.
 *
 * A human changes these files outside Vinyan (editor, git, Host CLI).
 *
 * Known limits: arbitrary code run by a test suite, `node_modules`, and
 * interactive CLI sessions are not contained here. That needs the L3 container.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { basename, dirname, join, relative, resolve, sep } from 'path';
import type { ParsedShellCommand } from './tools/shell-command-parser.ts';

/**
 * A tree is Vinyan's own source when it contains this file. The marker is
 * itself protected, so a governed write cannot remove it to switch the
 * boundary off, and clones and worktrees are covered without configuration.
 */
const SELF_MARKER = 'src/orchestrator/evaluator-boundary.ts';

/** Governance config in ANY workspace: it decides which oracles run. */
const GOVERNANCE_CONFIG = 'vinyan.json';

/** Everything under these is protected, including new files. */
const PROTECTED_DIRS = [
  // Computes verdicts
  'src/oracle/',
  'src/gate/',
  'src/guardrails/',
  'src/hms/',
  'src/orchestrator/critic/',
  'src/orchestrator/goal-satisfaction/',
  'src/orchestrator/test-gen/',
  'src/orchestrator/external-coding-cli/',
  // Decides promotion from verdicts
  'src/sleep-cycle/',
  'src/evolution/',
  'src/orchestrator/adaptive-params/',
  // Chooses which oracles run
  'src/config/',
];

/** Single files that compute, wire or enforce verdicts, or configure the tools that do. */
const PROTECTED_FILES = new Set([
  SELF_MARKER,
  'src/core/confidence-tier.ts',
  'src/core/subjective-opinion.ts',
  'src/orchestrator/capability-trust.ts',
  'src/orchestrator/core-loop.ts',
  'src/orchestrator/factory.ts',
  'src/orchestrator/oracle-gate-adapter.ts',
  'src/orchestrator/oracle-independence.ts',
  'src/orchestrator/phases/phase-verify.ts',
  'src/orchestrator/pipeline-confidence.ts',
  'src/orchestrator/shadow-runner.ts',
  'src/orchestrator/tools/file-tools.ts',
  'src/orchestrator/tools/shell-command-parser.ts',
  'src/orchestrator/tools/shell-policy.ts',
  'src/orchestrator/tools/shell-tools.ts',
  'src/orchestrator/tools/tool-executor.ts',
  'src/orchestrator/tools/tool-validator.ts',
  'src/orchestrator/verification-staging.ts',
  'src/orchestrator/worker/artifact-commit.ts',
  'biome.json',
  'bun.lock',
  'bunfig.toml',
  'package.json',
  'tsconfig.json',
  GOVERNANCE_CONFIG,
]);

/** Existing tests are evaluators. Adding a new test file stays allowed. */
const TEST_DIRS = ['tests/', 'load-tests/'];

/** Refused before a write, but too large to snapshot. */
const UNSNAPSHOTTED_DIRS = ['node_modules/'];

/** Nearest ancestor (or self) that is a Vinyan source tree. */
export function findSelfRoot(path: string): string | null {
  let dir = resolve(path);
  while (true) {
    if (existsSync(join(dir, SELF_MARKER))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Resolve symlinks in the part of `absPath` that exists, so an in-workspace
 * link cannot give a protected file an unprotected name.
 */
export function canonicalize(absPath: string): string {
  let existing = absPath;
  const missing: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return absPath;
    missing.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync(existing), ...missing);
}

function toRelative(root: string, absPath: string): string {
  return relative(root, absPath).split(sep).join('/');
}

function isUnder(path: string, dirs: readonly string[]): boolean {
  return dirs.some((dir) => path.startsWith(dir) || `${path}/` === dir);
}

/**
 * Why writing `filePath` would cross the boundary, or null when it is allowed.
 * `filePath` may be relative to `workspace` or absolute.
 */
export function evaluatorWriteViolation(workspace: string, filePath: string): string | null {
  const target = canonicalize(resolve(workspace, filePath));
  const outcome = 'Evaluator boundary: a change cannot modify what judges it. A human must make this edit.';

  // Lower-cased: on case-insensitive filesystems `SRC/gate` IS `src/gate`.
  if (toRelative(canonicalize(resolve(workspace)), target).toLowerCase() === GOVERNANCE_CONFIG) {
    return `${outcome} ('${GOVERNANCE_CONFIG}' selects the oracles)`;
  }

  const root = findSelfRoot(dirname(target));
  if (!root) return null;
  const rel = toRelative(root, target).toLowerCase();

  if (PROTECTED_FILES.has(rel) || isUnder(rel, PROTECTED_DIRS) || isUnder(rel, UNSNAPSHOTTED_DIRS)) {
    return `${outcome} ('${rel}' is part of Vinyan's evaluator)`;
  }
  if (isUnder(rel, TEST_DIRS) && existsSync(target)) {
    return `${outcome} ('${rel}' is an existing test; adding a new test file is allowed)`;
  }
  return null;
}

/**
 * The boundary as path patterns, to tell a CLI Delegate up front. Advisory:
 * enforcement is `EvaluatorSnapshot`.
 */
export function describeEvaluatorScope(cwd: string): string[] {
  if (!findSelfRoot(canonicalize(resolve(cwd)))) return [GOVERNANCE_CONFIG];
  return [...PROTECTED_DIRS, ...PROTECTED_FILES, ...TEST_DIRS.map((dir) => `${dir} (existing files)`)];
}

/** Git subcommands that leave working-tree files alone. */
const GIT_TREE_SAFE = new Set([
  'add',
  'blame',
  'branch',
  'commit',
  'describe',
  'fetch',
  'log',
  'ls-files',
  'rev-parse',
  'shortlog',
  'show',
  'status',
  'diff',
]);

/** For allowlisted commands: does this invocation rewrite files? Per tool, since `-w` and `-o` mean other things to grep. */
const REWRITES_FILES: Record<string, (args: string[]) => boolean> = {
  git: (args) => !GIT_TREE_SAFE.has(args[0] ?? '') || args.some((a) => a.startsWith('--output')),
  bun: (args) => args[0] === 'run' && args[1] === 'format',
  prettier: (args) => args.some((a) => a === '-w' || a === '--write'),
  eslint: (args) => args.some((a) => a === '-o' || a.startsWith('--output-file') || /^--fix(?!-dry-run)/.test(a)),
  ruff: (args) =>
    args[0] === 'format' || args.some((a) => a === '-o' || a.startsWith('--fix') || a.startsWith('--output-file')),
  tsc: (args) => args.some((a) => /^--?(outfile|outdir|init|tsbuildinfofile|generatetrace)$/i.test(a)),
  find: (args) => args.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint.*|fls)$/.test(a)),
};

/**
 * Why a shell command needs a human in Vinyan's own tree, or null.
 * These commands name no target path the file check could inspect.
 */
export function evaluatorShellViolation(cwd: string, parsed: ParsedShellCommand): string | null {
  const args = [parsed.subcommand, ...parsed.args].filter((a): a is string => a !== undefined);
  if (!REWRITES_FILES[parsed.executable]?.(args)) return null;
  if (!findSelfRoot(canonicalize(resolve(cwd)))) return null;
  return `Evaluator boundary: '${parsed.raw.trim()}' can rewrite the files that judge Vinyan's own changes and needs human approval`;
}

type Entry = { kind: 'file'; content: Buffer; mode: number } | { kind: 'link'; target: string };

export interface BoundaryRestoration {
  /** Protected paths that were changed, added or deleted — relative to the protected root. */
  paths: string[];
  /** Where the altered versions were kept, or null when only deletions happened. */
  quarantineDir: string | null;
}

/**
 * Protected files as they were before an actor we cannot intercept ran.
 *
 * `restore()` puts them back and moves the altered versions to
 * `.vinyan/quarantine/`, so a human edit made at the same moment is kept too.
 */
export class EvaluatorSnapshot {
  private constructor(
    private readonly root: string,
    private readonly isSelf: boolean,
    private readonly entries: Map<string, Entry>,
  ) {}

  static capture(cwd: string): EvaluatorSnapshot {
    const canonical = canonicalize(resolve(cwd));
    const selfRoot = findSelfRoot(canonical);
    const root = selfRoot ?? canonical;
    return new EvaluatorSnapshot(root, selfRoot !== null, readProtected(root, selfRoot !== null));
  }

  restore(label: string): BoundaryRestoration {
    const now = readProtected(this.root, this.isSelf);
    const paths: string[] = [];
    const altered: string[] = [];
    for (const [path, before] of this.entries) {
      const after = now.get(path);
      if (after && sameEntry(before, after)) continue;
      paths.push(path);
      if (after) altered.push(path);
    }
    for (const path of now.keys()) {
      if (this.entries.has(path) || isUnder(path, TEST_DIRS)) continue;
      paths.push(path);
      altered.push(path);
    }
    if (paths.length === 0) return { paths, quarantineDir: null };

    const quarantineDir =
      altered.length > 0 ? join(this.root, '.vinyan', 'quarantine', label.replace(/[^\w.-]/g, '_')) : null;
    for (const path of altered) {
      writeEntry(join(quarantineDir!, path), now.get(path)!);
    }
    for (const path of paths) {
      const target = join(this.root, path);
      rmSync(target, { recursive: true, force: true });
      const before = this.entries.get(path);
      if (before) writeEntry(target, before);
    }
    return { paths: paths.sort(), quarantineDir };
  }
}

function sameEntry(a: Entry, b: Entry): boolean {
  if (a.kind === 'file' && b.kind === 'file') return a.mode === b.mode && a.content.equals(b.content);
  return a.kind === 'link' && b.kind === 'link' && a.target === b.target;
}

function writeEntry(target: string, entry: Entry): void {
  mkdirSync(dirname(target), { recursive: true });
  if (entry.kind === 'link') {
    rmSync(target, { force: true });
    symlinkSync(entry.target, target);
  } else {
    writeFileSync(target, entry.content, { mode: entry.mode });
  }
}

function readProtected(root: string, isSelf: boolean): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  const visit = (rel: string): void => {
    const abs = join(root, rel);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(abs);
    } catch {
      return; // absent — a later appearance shows up as an addition
    }
    if (stat.isSymbolicLink()) {
      entries.set(rel, { kind: 'link', target: readlinkSync(abs) });
    } else if (stat.isDirectory()) {
      for (const name of readdirSync(abs)) {
        if (name !== 'node_modules') visit(`${rel}/${name}`);
      }
    } else if (stat.isFile()) {
      entries.set(rel, { kind: 'file', content: readFileSync(abs), mode: stat.mode & 0o777 });
    }
  };
  if (!isSelf) {
    visit(GOVERNANCE_CONFIG);
    return entries;
  }
  for (const file of PROTECTED_FILES) visit(file);
  for (const dir of [...PROTECTED_DIRS, ...TEST_DIRS]) visit(dir.slice(0, -1));
  return entries;
}
