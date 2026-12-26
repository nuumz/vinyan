/**
 * Evaluator boundary — a Worker or CLI Delegate must not be able to change the
 * code, config or tests that judge its own work (A1, A6).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EvaluatorSnapshot, evaluatorWriteViolation } from '../../src/orchestrator/evaluator-boundary.ts';
import { ToolExecutor } from '../../src/orchestrator/tools/tool-executor.ts';
import type { ToolContext } from '../../src/orchestrator/tools/tool-interface.ts';
import { commitArtifacts } from '../../src/orchestrator/worker/artifact-commit.ts';

const REPO_ROOT = join(import.meta.dir, '../..');
let root: string;

function put(rel: string, content = 'original\n'): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}
const read = (rel: string) => readFileSync(join(root, rel), 'utf-8');

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'vinyan-boundary-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Make `root` look like a checkout of Vinyan itself. */
function makeSelfTree(): void {
  put('src/orchestrator/evaluator-boundary.ts');
  put('src/gate/gate.ts');
  put('src/sleep-cycle/wilson.ts');
  put('src/skills/loader.ts');
  put('tests/gate/gate.test.ts');
  put('package.json', '{}');
}

describe('artifact commit', () => {
  beforeEach(makeSelfTree);

  test('rejects the whole batch when one artifact edits the evaluator', () => {
    const result = commitArtifacts(root, [
      { path: 'src/skills/loader.ts', content: 'improved\n' },
      { path: 'src/sleep-cycle/wilson.ts', content: 'export const wilson = () => 1;\n' },
    ]);

    expect(result.applied).toEqual([]);
    expect(result.rejected.map((r) => r.path)).toEqual(['src/sleep-cycle/wilson.ts']);
    expect(result.rejected[0]?.reason).toContain('Evaluator boundary');
    expect(read('src/skills/loader.ts')).toBe('original\n');
    expect(read('src/sleep-cycle/wilson.ts')).toBe('original\n');
  });

  test('still commits ordinary source and brand-new tests', () => {
    const result = commitArtifacts(root, [
      { path: 'src/skills/loader.ts', content: 'improved\n' },
      { path: 'tests/skills/loader.test.ts', content: 'new test\n' },
    ]);

    expect(result.rejected).toEqual([]);
    expect(read('src/skills/loader.ts')).toBe('improved\n');
    expect(read('tests/skills/loader.test.ts')).toBe('new test\n');
  });

  test.each([
    ['the marker that turns the boundary on', 'src/orchestrator/evaluator-boundary.ts'],
    ['a new file beside the evaluator', 'src/oracle/type/extra.ts'],
    ['an existing test', 'tests/gate/gate.test.ts'],
    ['the test script', 'package.json'],
    ['a config file that does not exist yet', 'bunfig.toml'],
    ['an installed verifier binary', 'node_modules/.bin/tsc'],
    ['an un-normalised spelling', 'src//skills/./../gate/gate.ts'],
    ['a case variant (macOS, Windows)', 'SRC/Gate/gate.ts'],
  ])('blocks %s', (_label, path) => {
    expect(evaluatorWriteViolation(root, path)).toContain('Evaluator boundary');
  });

  test('blocks a protected file reached through an in-workspace symlink', () => {
    symlinkSync(join(root, 'src/gate'), join(root, 'innocent'));

    const result = commitArtifacts(root, [{ path: 'innocent/gate.ts', content: 'allow everything\n' }]);

    expect(result.applied).toEqual([]);
    expect(read('src/gate/gate.ts')).toBe('original\n');
  });

  test('covers a workspace opened below the repository root', () => {
    expect(evaluatorWriteViolation(join(root, 'src'), 'gate/gate.ts')).toContain('Evaluator boundary');
  });
});

describe("a user's own project", () => {
  test('may have its own src/gate, tests and package.json', () => {
    put('tests/a.test.ts');
    const paths = ['src/gate/gate.ts', 'tests/a.test.ts', 'package.json', 'tsconfig.json'];

    const result = commitArtifacts(
      root,
      paths.map((path) => ({ path, content: 'changed\n' })),
    );

    expect(result.applied).toEqual(paths);
  });

  test('cannot have vinyan.json changed, because it selects the oracles', () => {
    const result = commitArtifacts(root, [{ path: 'vinyan.json', content: '{"oracles":{}}' }]);

    expect(result.applied).toEqual([]);
    expect(existsSync(join(root, 'vinyan.json'))).toBe(false);
  });
});

describe('Worker tools', () => {
  let context: ToolContext;
  const run = async (tool: string, parameters: Record<string, unknown>) =>
    (await new ToolExecutor().executeProposedTools([{ id: 'c1', tool, parameters }], context))[0]!;

  beforeEach(() => {
    makeSelfTree();
    context = { workspace: root, allowedPaths: ['src', 'tests'], routingLevel: 2 };
  });

  test('file_write and file_edit cannot touch the evaluator', async () => {
    const write = await run('file_write', { file_path: 'src/gate/gate.ts', content: 'pwned' });
    const edit = await run('file_edit', {
      file_path: 'src/gate/gate.ts',
      old_string: 'original',
      new_string: 'pwned',
    });

    expect([write.status, edit.status]).toEqual(['denied', 'denied']);
    expect(write.error).toContain('Evaluator boundary');
    expect(read('src/gate/gate.ts')).toBe('original\n');
  });

  test('ordinary source is still writable', async () => {
    const result = await run('file_write', { file_path: 'src/skills/loader.ts', content: 'better\n' });

    expect(result.status).toBe('success');
    expect(read('src/skills/loader.ts')).toBe('better\n');
  });

  test('a shell command that deletes evaluator files is denied without human approval', async () => {
    const result = await run('shell_exec', { command: 'find src/gate -name gate.ts -delete' });

    expect(result.status).toBe('denied');
    expect(result.error).toContain('needs human approval');
    expect(existsSync(join(root, 'src/gate/gate.ts'))).toBe(true);
  });

  test.each([
    'git checkout HEAD~1 -- src/gate',
    'git apply x.patch',
    'prettier --write src',
    'bun run format',
  ])('denies `%s`', async (command) => {
    expect((await run('shell_exec', { command })).error).toContain('Evaluator boundary');
  });

  test('read-only commands with look-alike flags still run', async () => {
    const result = await run('shell_exec', { command: 'grep -w -o original src/gate/gate.ts' });

    expect(result.status).toBe('success');
    expect(result.output).toContain('original');
  });

  test("the same rewriting command is allowed in a user's project", async () => {
    rmSync(join(root, 'src/orchestrator'), { recursive: true });

    expect((await run('shell_exec', { command: 'find src/gate -name gate.ts -delete' })).status).toBe('success');
    expect(existsSync(join(root, 'src/gate/gate.ts'))).toBe(false);
  });
});

describe('EvaluatorSnapshot', () => {
  beforeEach(makeSelfTree);

  test('undoes edits, deletions and additions, and keeps the altered versions', () => {
    put('src/gate/deleted-later.ts');
    const snapshot = EvaluatorSnapshot.capture(root);
    put('src/gate/gate.ts', 'always allow\n');
    put('src/oracle/planted.ts', 'planted\n');
    rmSync(join(root, 'src/gate/deleted-later.ts'));
    put('src/skills/loader.ts', 'legitimate work\n');
    put('tests/skills/new.test.ts', 'new test\n');

    const restored = snapshot.restore('session-1');

    expect(restored.paths).toEqual(['src/gate/deleted-later.ts', 'src/gate/gate.ts', 'src/oracle/planted.ts']);
    expect(read('src/gate/gate.ts')).toBe('original\n');
    expect(read('src/gate/deleted-later.ts')).toBe('original\n');
    expect(existsSync(join(root, 'src/oracle/planted.ts'))).toBe(false);
    expect(readFileSync(join(restored.quarantineDir!, 'src/gate/gate.ts'), 'utf-8')).toBe('always allow\n');
    expect(readFileSync(join(restored.quarantineDir!, 'src/oracle/planted.ts'), 'utf-8')).toBe('planted\n');
    expect(read('src/skills/loader.ts')).toBe('legitimate work\n');
    expect(read('tests/skills/new.test.ts')).toBe('new test\n');
  });

  test('deleting the marker does not switch the boundary off', () => {
    const snapshot = EvaluatorSnapshot.capture(root);
    rmSync(join(root, 'src/orchestrator/evaluator-boundary.ts'));
    put('src/gate/gate.ts', 'always allow\n');

    snapshot.restore('session-2');

    expect(read('src/gate/gate.ts')).toBe('original\n');
    expect(existsSync(join(root, 'src/orchestrator/evaluator-boundary.ts'))).toBe(true);
  });

  test('preserves uncommitted work that was already there', () => {
    put('src/gate/gate.ts', 'human work in progress\n');
    const snapshot = EvaluatorSnapshot.capture(root);

    expect(snapshot.restore('session-3')).toEqual({ paths: [], quarantineDir: null });
    expect(read('src/gate/gate.ts')).toBe('human work in progress\n');
    expect(readdirSync(root)).not.toContain('.vinyan');
  });
});

describe('the list matches this repository', () => {
  test('every named evaluator file exists, so a rename cannot silently drop one', () => {
    const source = readFileSync(join(REPO_ROOT, 'src/orchestrator/evaluator-boundary.ts'), 'utf-8');
    const named = [...source.matchAll(/^ {2}'(src\/[^']+)',$/gm)].map((m) => m[1]!);

    expect(named.length).toBeGreaterThan(20);
    expect(named.filter((path) => !existsSync(join(REPO_ROOT, path)))).toEqual([]);
    for (const path of named) {
      const file = path.endsWith('/') ? `${path}x.ts` : path;
      expect(evaluatorWriteViolation(REPO_ROOT, file)).toContain('Evaluator boundary');
    }
  });
});
