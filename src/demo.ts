import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAudit } from './audit.js';
import { formatAuditReport, formatMutationReport } from './formatters.js';
import { removeSandboxCopy, runMutationTesting } from './mutator.js';

export async function runBuiltInDemo(color = true): Promise<{ output: string; passed: boolean }> {
  const demoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'testlens-demo-'));
  try {
    fs.mkdirSync(path.join(demoRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(demoRoot, 'test'), { recursive: true });

    fs.writeFileSync(
      path.join(demoRoot, 'package.json'),
      JSON.stringify({
        name: 'testlens-demo-sample',
        version: '0.1.0',
        type: 'module',
        scripts: { test: 'node --test test/*.test.mjs' },
      }),
      'utf8'
    );

    fs.writeFileSync(
      path.join(demoRoot, 'src', 'billing.mjs'),
      [
        'export function computeDiscountedTotal(price, quantity, isVip) {',
        '  if (price < 0 || quantity <= 0) {',
        "    throw new Error('Invalid price or quantity');",
        '  }',
        '  const subtotal = price * quantity;',
        '  const rate = isVip && subtotal >= 100 ? 0.2 : 0;',
        '  return Number((subtotal * (1 - rate)).toFixed(2));',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );

    const theaterTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeDiscountedTotal } from '../src/billing.mjs';",
      '',
      "test('smoke check billing without asserting exact total', () => {",
      '  const result = computeDiscountedTotal(25, 2, false);',
      '  assert.ok(result);',
      '});',
      '',
      "test('rejects invalid price via unguarded try/catch', () => {",
      '  try {',
      '    computeDiscountedTotal(-5, 1, false);',
      '  } catch (err) {',
      "    assert.match(err.message, /Invalid/);",
      '  }',
      '});',
      '',
      "test('unawaited async rejection check', async () => {",
      "  assert.rejects(async () => computeDiscountedTotal(10, 0, false), /Invalid/);",
      '});',
      '',
    ].join('\n');

    const hardenedTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeDiscountedTotal } from '../src/billing.mjs';",
      '',
      "test('applies VIP 20% discount at exact threshold 100 and excludes non-VIP', () => {",
      '  assert.strictEqual(computeDiscountedTotal(50, 2, true), 80);',
      '  assert.strictEqual(computeDiscountedTotal(49, 2, true), 98);',
      '  assert.strictEqual(computeDiscountedTotal(50, 2, false), 100);',
      '});',
      '',
      "test('throws on negative price or non-positive quantity', () => {",
      "  assert.throws(() => computeDiscountedTotal(-1, 1, false), /Invalid price or quantity/);",
      "  assert.throws(() => computeDiscountedTotal(0, 0, false), /Invalid price or quantity/);",
      "  assert.strictEqual(computeDiscountedTotal(0, 1, false), 0);",
      '});',
      '',
    ].join('\n');

    const testPath = path.join(demoRoot, 'test', 'billing.test.mjs');
    fs.writeFileSync(testPath, theaterTest, 'utf8');

    const beforeAudit = runAudit({ rootDir: demoRoot, failOn: 'high', minScore: 70 });
    const beforeMutate = await runMutationTesting({
      rootDir: demoRoot,
      targets: ['src/billing.mjs'],
      maxMutants: 12,
      minMutationScore: 75,
      concurrency: 2,
    });

    fs.writeFileSync(testPath, hardenedTest, 'utf8');

    const afterAudit = runAudit({ rootDir: demoRoot, failOn: 'high', minScore: 70 });
    const afterMutate = await runMutationTesting({
      rootDir: demoRoot,
      targets: ['src/billing.mjs'],
      maxMutants: 12,
      minMutationScore: 75,
      concurrency: 2,
    });

    const output = [
      '=== 1. Green Test Theater (All Tests Pass, Low Oracle & Surviving Mutants) ===',
      formatAuditReport(beforeAudit, 'text', color),
      '',
      formatMutationReport(beforeMutate, 'text', color),
      '',
      '=== 2. Hardened Test Suite (Zero Findings & High Mutation Kill Score) ===',
      formatAuditReport(afterAudit, 'text', color),
      '',
      formatMutationReport(afterMutate, 'text', color),
    ].join('\n');

    return {
      output,
      passed: !beforeAudit.passed && afterAudit.passed && afterMutate.passed,
    };
  } finally {
    removeSandboxCopy(demoRoot);
  }
}
