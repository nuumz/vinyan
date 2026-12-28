/**
 * Independent grader (A1). It runs the function itself against checks that no
 * part of Vinyan has seen, so neither the model nor Vinyan's oracles can decide
 * their own score.
 *
 * The code under test was written by a model, so it runs in a child process
 * with a time limit and without the environment, which may hold API keys.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BenchTask } from './suite.ts';

const TIMEOUT_MS = 10_000;

const HARNESS = `
const { file, fn, cases, token } = JSON.parse(process.argv[2]);
const passed = await (async () => {
  try {
    const target = (await import(file))[fn];
    return cases.every((c) => {
      let value;
      try {
        value = target(...c.args);
      } catch (error) {
        return c.throws !== undefined && String(error?.message).includes(c.throws);
      }
      return c.throws === undefined && Bun.deepEquals(value, c.returns, true);
    });
  } catch {
    return false;
  }
})();
console.log(token + (passed ? ':pass' : ':fail'));
process.exit(0);
`;

/** True when `source`, as the content of the task's file, passes every hidden check. */
export async function passesHiddenChecks(task: BenchTask, source: string): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), 'vinyan-grade-'));
  try {
    const file = join(dir, 'candidate.ts');
    const harness = join(dir, 'harness.ts');
    writeFileSync(file, source);
    writeFileSync(harness, HARNESS);
    // The code under test could print a verdict of its own; it cannot know the token.
    const token = crypto.randomUUID();
    const proc = Bun.spawn(
      [process.execPath, harness, JSON.stringify({ file, fn: task.fn, cases: task.hidden, token })],
      { cwd: dir, env: { PATH: process.env.PATH ?? '' }, stdout: 'pipe', stderr: 'ignore', timeout: TIMEOUT_MS },
    );
    const output = await new Response(proc.stdout).text();
    await proc.exited;
    return output.includes(`${token}:pass`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
