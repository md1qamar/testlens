import test from 'node:test';
import assert from 'node:assert/strict';
import { auditTypeScriptTestFile } from '../src/ts-test-auditor.js';

test('detects assertionless test, weak-only test, and tautology', () => {
  const sample = `
import test from 'node:test';
import assert from 'node:assert/strict';

test('runs without verifying anything', () => {
  const x = 1 + 2;
  void x;
});

test('weak existence check only', () => {
  const res = { ok: true };
  assert.ok(res);
});

test('tautological comparison', () => {
  const value = compute(5);
  expect(value).toBe(value);
  assert.strictEqual(42, 42);
});
`;
  const res = auditTypeScriptTestFile('test/theater.test.ts', sample);
  assert.strictEqual(res.testCases.length, 3);
  const rules = res.findings.map((f) => f.ruleId);
  assert.ok(rules.includes('TL-NOASSERT-001'));
  assert.ok(rules.includes('TL-WEAK-001'));
  assert.ok(rules.includes('TL-TAUT-001'));
  assert.strictEqual(res.findings.filter((f) => f.ruleId === 'TL-TAUT-001').length, 2);
});

test('detects unguarded try/catch error tests and unawaited async rejections', () => {
  const sample = `
import { describe, it, expect } from 'vitest';

describe('errors', () => {
  it('swallows non-throwing path', () => {
    try {
      parseConfig('');
    } catch (err) {
      expect(err.message).toBe('empty');
    }
  });

  it('forgets await on rejects assertion', async () => {
    expect(loadUser('missing')).rejects.toThrow('not found');
  });

  it('properly awaits rejects and guards try/catch', async () => {
    await expect(loadUser('missing')).rejects.toThrow('not found');
    try {
      parseConfig('');
      expect.fail('must throw');
    } catch (err) {
      expect(err.message).toBe('empty');
    }
  });
});
`;
  const res = auditTypeScriptTestFile('test/errors.test.ts', sample);
  const catchFindings = res.findings.filter((f) => f.ruleId === 'TL-CATCH-001');
  const asyncFindings = res.findings.filter((f) => f.ruleId === 'TL-ASYNC-001');
  assert.strictEqual(catchFindings.length, 1);
  assert.strictEqual(catchFindings[0].testName, 'swallows non-throwing path');
  assert.strictEqual(asyncFindings.length, 1);
  assert.strictEqual(asyncFindings[0].testName, 'forgets await on rejects assertion');
  assert.strictEqual(res.hasNegativeAssertions, true);
});

test('detects mirror mocking, call-only mock assertions, and self-mocking', () => {
  const sample = `
import { test, expect, vi } from 'vitest';
vi.mock('../src/billing');

test('only verifies mock was called', () => {
  const fn = vi.fn();
  fn('a');
  expect(fn).toHaveBeenCalledWith('a');
});

test('mirror mocks literal output', async () => {
  const fetchUser = vi.fn().mockResolvedValue({ role: 'admin' });
  const user = await fetchUser();
  expect(user).toEqual({ role: 'admin' });
});
`;
  const res = auditTypeScriptTestFile('test/billing.test.ts', sample);
  const mockFindings = res.findings.filter((f) => f.ruleId === 'TL-MOCK-001');
  assert.strictEqual(mockFindings.length, 3);
});

test('detects skipped/focused tests and flakiness hazards while crediting local helpers', () => {
  const sample = `
import test from 'node:test';
import assert from 'node:assert/strict';

function assertResultShape(out: { sum: number }) {
  assert.strictEqual(out.sum, 10);
}

test.skip('skipped test', () => {
  assert.strictEqual(1, 2);
});

test.only('focused flaky test', async () => {
  const n = Math.random();
  await fetch('https://api.example.com/ping');
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(n >= 0);
});

test('clean helper-delegated test', () => {
  assertResultShape({ sum: 10 });
});
`;
  const res = auditTypeScriptTestFile('test/mixed.test.ts', sample);
  const skipFindings = res.findings.filter((f) => f.ruleId === 'TL-SKIP-001');
  const flakyFindings = res.findings.filter((f) => f.ruleId === 'TL-FLAKY-001');
  assert.strictEqual(skipFindings.length, 2);
  assert.strictEqual(flakyFindings.length, 3);

  const cleanCase = res.testCases.find((t) => t.name === 'clean helper-delegated test');
  assert.ok(cleanCase);
  assert.strictEqual(cleanCase.strongAssertions, 1);
  assert.strictEqual(cleanCase.findingsCount, 0);
});
