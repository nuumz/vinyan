import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { HypothesisTuple } from '../../../src/core/types.ts';
import { isAbstention } from '../../../src/core/types.ts';
import { verify as verifyResponse } from '../../../src/oracle/ast/ast-verifier.ts';
import { asVerdict } from '../../helpers/oracle-verdict.ts';

/** Narrowing wrapper — most tests here exercise the verdict path. */
function verify(hypothesis: HypothesisTuple) {
  return asVerdict(verifyResponse(hypothesis));
}

describe('ast-oracle', () => {
  let tempDir: string;
  let testFile: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'vinyan-ast-test-'));
    testFile = join(tempDir, 'sample.ts');
    writeFileSync(
      testFile,
      `import { readFileSync } from "fs";
import { join } from "path";

export function greet(name: string, greeting: string): string {
  return \`\${greeting}, \${name}!\`;
}

export class UserService {
  getUser(id: number): string {
    return "user-" + id;
  }
}

export interface Config {
  host: string;
  port: number;
}

export const DEFAULT_PORT = 3000;

export type UserId = string;
`,
    );
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function makeHypothesis(pattern: string, context?: Record<string, unknown>): HypothesisTuple {
    return { target: testFile, pattern, context, workspace: tempDir };
  }

  // --- symbol-exists ---

  test('symbol-exists: finds function', () => {
    const verdict = verify(makeHypothesis('symbol-exists', { symbolName: 'greet' }));
    expect(verdict.verified).toBe(true);
    expect(verdict.evidence).toHaveLength(1);
    expect(verdict.evidence[0]!.line).toBe(4);
    expect(verdict.evidence[0]!.snippet).toContain('function greet');
  });

  test('symbol-exists: finds class', () => {
    const verdict = verify(makeHypothesis('symbol-exists', { symbolName: 'UserService' }));
    expect(verdict.verified).toBe(true);
    expect(verdict.evidence[0]!.snippet).toContain('class UserService');
  });

  test('symbol-exists: finds interface', () => {
    const verdict = verify(makeHypothesis('symbol-exists', { symbolName: 'Config' }));
    expect(verdict.verified).toBe(true);
  });

  test('symbol-exists: finds const variable', () => {
    const verdict = verify(makeHypothesis('symbol-exists', { symbolName: 'DEFAULT_PORT' }));
    expect(verdict.verified).toBe(true);
  });

  test('symbol-exists: finds type alias', () => {
    const verdict = verify(makeHypothesis('symbol-exists', { symbolName: 'UserId' }));
    expect(verdict.verified).toBe(true);
  });

  test('symbol-exists: missing symbol returns verified=false', () => {
    const verdict = verify(makeHypothesis('symbol-exists', { symbolName: 'nonExistent' }));
    expect(verdict.verified).toBe(false);
    expect(verdict.reason).toContain('not found');
  });

  test('symbol-exists: missing symbolName abstains (A2 — misconfiguration is not a failure)', () => {
    const response = verifyResponse(makeHypothesis('symbol-exists', {}));
    expect(isAbstention(response)).toBe(true);
    if (isAbstention(response)) {
      expect(response.reason).toBe('insufficient_data');
      expect(response.prerequisites?.join(' ')).toContain('symbolName');
    }
  });

  // --- function-signature ---

  test('function-signature: correct param count', () => {
    const verdict = verify(makeHypothesis('function-signature', { functionName: 'greet', paramCount: 2 }));
    expect(verdict.verified).toBe(true);
    expect(verdict.evidence).toHaveLength(1);
  });

  test('function-signature: wrong param count', () => {
    const verdict = verify(makeHypothesis('function-signature', { functionName: 'greet', paramCount: 3 }));
    expect(verdict.verified).toBe(false);
    expect(verdict.reason).toContain('Expected 3 params, found 2');
  });

  test('function-signature: correct param names', () => {
    const verdict = verify(
      makeHypothesis('function-signature', { functionName: 'greet', params: ['name', 'greeting'] }),
    );
    expect(verdict.verified).toBe(true);
  });

  test('function-signature: wrong param names', () => {
    const verdict = verify(makeHypothesis('function-signature', { functionName: 'greet', params: ['user', 'msg'] }));
    expect(verdict.verified).toBe(false);
    expect(verdict.reason).toContain('Param name mismatch');
  });

  test('function-signature: function not found', () => {
    const verdict = verify(makeHypothesis('function-signature', { functionName: 'missing', paramCount: 1 }));
    expect(verdict.verified).toBe(false);
    expect(verdict.reason).toContain('not found');
  });

  // --- import-exists ---

  test('import-exists: finds import', () => {
    const verdict = verify(makeHypothesis('import-exists', { moduleSpecifier: 'fs' }));
    expect(verdict.verified).toBe(true);
    expect(verdict.evidence[0]!.line).toBe(1);
  });

  test('import-exists: finds path import', () => {
    const verdict = verify(makeHypothesis('import-exists', { moduleSpecifier: 'path' }));
    expect(verdict.verified).toBe(true);
  });

  test('import-exists: missing import', () => {
    const verdict = verify(makeHypothesis('import-exists', { moduleSpecifier: 'zod' }));
    expect(verdict.verified).toBe(false);
    expect(verdict.reason).toContain('not found');
  });

  // --- unknown pattern ---

  test('unknown pattern abstains as out_of_domain', () => {
    const response = verifyResponse(makeHypothesis('unknown-pattern'));
    expect(isAbstention(response)).toBe(true);
    if (isAbstention(response)) {
      expect(response.reason).toBe('out_of_domain');
      expect(response.prerequisites?.join(' ')).toContain('Unknown pattern');
    }
  });

  // --- opinion orientation (SL fusion input) ---

  test('failing verdict carries disbelief, not belief', () => {
    const verdict = verify(makeHypothesis('symbol-exists', { symbolName: 'nonExistent' }));
    expect(verdict.verified).toBe(false);
    expect(verdict.opinion).toBeDefined();
    expect(verdict.opinion!.disbelief).toBeGreaterThan(verdict.opinion!.belief);
  });

  test('passing verdict carries belief', () => {
    const verdict = verify(makeHypothesis('symbol-exists', { symbolName: 'greet' }));
    expect(verdict.verified).toBe(true);
    expect(verdict.opinion!.belief).toBeGreaterThan(verdict.opinion!.disbelief);
  });

  // --- file hashes ---

  test('verdict includes file hash', () => {
    const verdict = verify(makeHypothesis('symbol-exists', { symbolName: 'greet' }));
    expect(verdict.fileHashes[testFile]).toMatch(/^[a-f0-9]{64}$/);
  });

  // --- other languages ---

  test.each(['README.md', 'ci.yml', 'main.py', 'Dockerfile'])('abstains on %s instead of calling it broken', (name) => {
    const target = join(tempDir, name);
    writeFileSync(target, "# it's: not [TypeScript\n");

    const response = verifyResponse({ ...makeHypothesis('symbol-exists', { symbolName: 'greet' }), target });

    expect(isAbstention(response) && response.reason).toBe('out_of_domain');
  });

  // --- duration ---

  test('verdict includes duration', () => {
    const verdict = verify(makeHypothesis('symbol-exists', { symbolName: 'greet' }));
    expect(verdict.durationMs).toBeGreaterThanOrEqual(0);
  });
});
