import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAudit } from '../src/audit.js';
import { removeSandboxCopy } from '../src/mutator.js';

test('flags uncovered branching exports and missing error-path tests', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testlens-cov-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, 'src', 'orders.ts'),
      [
        'export function validateOrder(amount: number, currency: string): number {',
        '  if (amount <= 0) throw new Error("Amount must be positive");',
        '  if (currency !== "USD" && currency !== "EUR") throw new Error("Unsupported currency");',
        '  return amount;',
        '}',
        '',
        'export function untestedRiskLogic(flag: boolean, count: number): string {',
        '  if (flag && count > 10) return "high";',
        '  if (count > 0) return "low";',
        '  return "none";',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(dir, 'test', 'orders.test.ts'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { validateOrder } from '../src/orders.js';",
        '',
        "test('validates positive USD order', () => {",
        "  assert.strictEqual(validateOrder(100, 'USD'), 100);",
        '});',
        '',
      ].join('\n'),
      'utf8'
    );

    const report = runAudit({ rootDir: dir, failOn: 'high', minScore: 60 });
    const ruleIds = report.findings.map((f) => f.ruleId);
    assert.ok(ruleIds.includes('TL-UNCOV-001'));
    assert.ok(ruleIds.includes('TL-ERRPATH-001'));
    assert.strictEqual(report.summary.exportedSymbols, 2);
    assert.strictEqual(report.summary.coveredExportedSymbols, 1);

    // Now cover both symbols and add negative assertion
    fs.writeFileSync(
      path.join(dir, 'test', 'orders.test.ts'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { validateOrder, untestedRiskLogic } from '../src/orders.js';",
        '',
        "test('validates order happy and error paths', () => {",
        "  assert.strictEqual(validateOrder(100, 'USD'), 100);",
        "  assert.throws(() => validateOrder(-1, 'USD'), /positive/);",
        "  assert.strictEqual(untestedRiskLogic(true, 11), 'high');",
        "  assert.strictEqual(untestedRiskLogic(false, 0), 'none');",
        '});',
        '',
      ].join('\n'),
      'utf8'
    );

    const clean = runAudit({ rootDir: dir, failOn: 'medium', minScore: 95 });
    assert.strictEqual(clean.passed, true);
    assert.strictEqual(clean.score, 100);
    assert.strictEqual(clean.findings.length, 0);
    assert.strictEqual(clean.summary.coveredExportedSymbols, 2);
  } finally {
    removeSandboxCopy(dir);
  }
});
