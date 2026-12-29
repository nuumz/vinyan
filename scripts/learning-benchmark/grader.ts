/**
 * Independent grader (A1). It runs the function itself against checks that no
 * part of Vinyan has seen, so neither the model nor Vinyan's oracles can decide
 * their own score.
 *
 * The code under test was written by a model, so it runs in a child process
 * with a time limit and without the environment, which may hold API keys. That
 * process gets the arguments and reports what came back. The expected answers
 * stay here, where the code under test can neither read them nor touch the
 * comparison.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { BenchTask, Case } from './suite.ts';

const TIMEOUT_MS = 10_000;

const HARNESS = `
const { file, fn, calls } = JSON.parse(process.argv[2]);
const target = (await import(file))[fn];
const results = calls.map((args) => {
  try {
    return { returned: target(...args) };
  } catch (error) {
    return { threw: String(error?.message) };
  }
});
console.log(JSON.stringify(results));
process.exit(0);
`;

const ResultsSchema = z.array(z.object({ returned: z.unknown().optional(), threw: z.string().optional() }));

/** What each call did, or nothing if the code did not run to the end. */
function readResults(output: string): z.infer<typeof ResultsSchema> {
  try {
    // The harness prints last; the code under test may have printed before it.
    return ResultsSchema.parse(JSON.parse(output.trimEnd().split('\n').at(-1) ?? ''));
  } catch {
    return [];
  }
}

function meets(expected: Case, result: { returned?: unknown; threw?: string } | undefined): boolean {
  if (!result) return false;
  if (expected.throws !== undefined) return result.threw?.includes(expected.throws) ?? false;
  return result.threw === undefined && Bun.deepEquals(result.returned, expected.returns, true);
}

/** True when `source`, as the content of the task's file, passes every hidden check. */
export async function passesHiddenChecks(task: BenchTask, source: string): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), 'vinyan-grade-'));
  try {
    const file = join(dir, 'candidate.ts');
    const harness = join(dir, 'harness.ts');
    writeFileSync(file, source);
    writeFileSync(harness, HARNESS);
    const calls = task.hidden.map((c) => c.args);
    const proc = Bun.spawn([process.execPath, harness, JSON.stringify({ file, fn: task.fn, calls })], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: TIMEOUT_MS,
    });
    const output = await new Response(proc.stdout).text();
    await proc.exited;
    const results = readResults(output);
    return task.hidden.every((c, i) => meets(c, results[i]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
