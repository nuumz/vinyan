/**
 * Stands in for the `claude` binary: speaks the same stream-json permission
 * protocol (recorded from Claude Code 2.1.358) and performs an action only
 * when it is told it may. FAKE_CLAUDE_PLAN is a JSON list of actions.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

interface Action {
  tool: 'Write' | 'Bash';
  input: Record<string, string>;
}

if (process.argv.includes('--version')) {
  console.log('9.9.9 (Claude Code)');
  process.exit(0);
}
if (process.argv.includes('--help')) {
  console.log('-p, --print --input-format stream-json --output-format --permission-mode');
  process.exit(0);
}

const plan = JSON.parse(await Bun.file(`${process.env.HOME}/plan.json`).text()) as {
  actions: Action[];
  silentMs?: number;
  noEnvelope?: boolean;
};
const lines = (async function* () {
  let buffer = '';
  for await (const chunk of Bun.stdin.stream()) {
    buffer += new TextDecoder().decode(chunk);
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      yield JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  }
})();
const say = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

await lines.next(); // the prompt
if (!process.argv.join(' ').includes('--permission-prompt-tool stdio')) process.exit(4);
if (plan.silentMs) await Bun.sleep(plan.silentMs);

const changedFiles: string[] = [];
const blockers: string[] = [];
for (const [index, action] of plan.actions.entries()) {
  const id = `req-${index}`;
  const request = { subtype: 'can_use_tool', tool_name: action.tool, input: action.input };
  const text = `${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`;
  // Split mid-message with stderr noise between, as pipes do.
  process.stdout.write(text.slice(0, 40));
  process.stderr.write('warning: noise\n');
  await Bun.sleep(20);
  process.stdout.write(text.slice(40));

  const reply = (await lines.next()).value;
  if (!reply) process.exit(5); // stdin closed: nobody can answer
  const { request_id, response } = reply.response;
  if (reply.type !== 'control_response' || request_id !== id) process.exit(6);
  if (response.behavior !== 'allow') {
    blockers.push(response.message);
  } else if (action.tool === 'Write') {
    const { file_path, content } = response.updatedInput;
    mkdirSync(dirname(file_path), { recursive: true });
    writeFileSync(file_path, content);
    changedFiles.push(file_path);
  } else {
    Bun.spawnSync(['sh', '-c', response.updatedInput.command]);
  }
}

const envelope = {
  status: blockers.length > 0 ? 'needs_approval' : 'completed',
  providerId: 'claude-code',
  summary: 'done',
  changedFiles,
  verification: { claimedPassed: blockers.length === 0, details: '' },
  blockers,
};
const result = plan.noEnvelope
  ? 'I could not do that.'
  : `<CODING_CLI_RESULT>\n${JSON.stringify(envelope)}\n</CODING_CLI_RESULT>`;
say({ type: 'result', subtype: 'success', is_error: false, result });
await lines.next(); // the real CLI also waits here until stdin closes
