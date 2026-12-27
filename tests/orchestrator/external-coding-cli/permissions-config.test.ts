import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearConfigCache } from '../../../src/config/loader.ts';
import { CodingCliTaskRequestSchema } from '../../../src/orchestrator/external-coding-cli/index.ts';
import { createOrchestrator } from '../../../src/orchestrator/factory.ts';
import { LLMProviderRegistry } from '../../../src/orchestrator/llm/provider-registry.ts';

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'vinyan-cli-permissions-'));
  clearConfigCache();
});
afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
  clearConfigCache();
});

/** The policy a task that asks for nothing special runs under. */
async function effectivePolicy(vinyanJson?: unknown) {
  if (vinyanJson) writeFileSync(join(workspace, 'vinyan.json'), JSON.stringify(vinyanJson));
  const orchestrator = createOrchestrator({
    workspace,
    registry: new LLMProviderRegistry(),
    useSubprocess: false,
  });
  try {
    const controller = orchestrator.codingCliController!;
    const session = await controller.createSession(
      CodingCliTaskRequestSchema.parse({ taskId: 't', rootGoal: 'g', cwd: workspace }),
      'claude-code',
    );
    return session.task.approvalPolicy;
  } finally {
    await orchestrator.close();
  }
}

test('without configuration a human approves everything', async () => {
  expect(await effectivePolicy()).toEqual({
    autoApproveReadOnly: false,
    requireHumanForWrites: true,
    requireHumanForShell: true,
    requireHumanForGit: true,
    allowDangerousSkipPermissions: false,
  });
});

test('vinyan.json relaxes only what it names, and cannot switch the checks off', async () => {
  const policy = await effectivePolicy({
    codingCli: {
      permissions: { requireHumanForWrites: false, requireHumanForGit: false, allowDangerousSkipPermissions: true },
    },
  });

  expect(policy.requireHumanForWrites).toBe(false);
  expect(policy.requireHumanForShell).toBe(true);
  expect(policy.requireHumanForGit).toBe(true);
  expect(policy.allowDangerousSkipPermissions).toBe(false);
});
