import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyMutantToSource,
  generateMutantsForSource,
  removeSandboxCopy,
  runMutationTesting,
} from '../src/mutator.js';

test('generates surgical AST mutants and skips string concatenation & type nodes', () => {
  const src = `
export interface Rule { ok: boolean }
export function checkQuota(used: number, limit: number, bypass: boolean): string {
  const label = 'quota:' + used;
  if (!bypass && used >= limit) {
    return label + ':exceeded';
  }
  return label + ':ok';
}
`;
  const mutants = generateMutantsForSource('src/quota.ts', src);
  assert.ok(mutants.length >= 4);
  assert.ok(mutants.every((m) => !m.snippetBefore.includes("label = 'quota:'")));
  assert.ok(mutants.some((m) => m.kind === 'relational' && m.operatorBefore === '>=' && m.operatorAfter === '>'));
  assert.ok(mutants.some((m) => m.kind === 'logical' && m.operatorBefore === '&&' && m.operatorAfter === '||'));
  assert.ok(mutants.some((m) => m.kind === 'unary-negate'));
  assert.ok(mutants.some((m) => m.kind === 'conditional-branch'));

  const firstApplied = applyMutantToSource(src, mutants[0]);
  assert.notStrictEqual(firstApplied, src);
});

test('mutation runner detects weak test survivors vs strong suite kills without modifying workspace', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testlens-mut-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'mut-fixture',
        version: '0.1.0',
        type: 'module',
        scripts: { test: 'node --test test/*.test.mjs' },
      }),
      'utf8'
    );

    const mathSource = [
      'export function computeFee(amount, isMember) {',
      '  if (amount <= 0) return -1;',
      '  if (isMember && amount >= 100) return 0;',
      '  return 15;',
      '}',
      '',
    ].join('\n');
    const srcPath = path.join(dir, 'src', 'clamp.mjs');
    fs.writeFileSync(srcPath, mathSource, 'utf8');

    const testPath = path.join(dir, 'test', 'clamp.test.mjs');
    // Weak test: only checks normal non-member amount
    fs.writeFileSync(
      testPath,
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { computeFee } from '../src/clamp.mjs';",
        '',
        "test('returns standard fee', () => {",
        '  assert.strictEqual(computeFee(50, false), 15);',
        '});',
        '',
      ].join('\n'),
      'utf8'
    );

    const weakReport = await runMutationTesting({
      rootDir: dir,
      targets: ['src/clamp.mjs'],
      maxMutants: 12,
      minMutationScore: 80,
      concurrency: 2,
    });
    assert.strictEqual(weakReport.baselinePassed, true);
    assert.ok(weakReport.survived > 0);
    assert.strictEqual(weakReport.passed, false);
    assert.strictEqual(fs.readFileSync(srcPath, 'utf8'), mathSource);

    // Hardened test: exercises exact thresholds 0, 1, 99, 100 and member flag
    fs.writeFileSync(
      testPath,
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { computeFee } from '../src/clamp.mjs';",
        '',
        "test('enforces exact fee thresholds and member free shipping', () => {",
        '  assert.strictEqual(computeFee(-1, true), -1);',
        '  assert.strictEqual(computeFee(0, true), -1);',
        '  assert.strictEqual(computeFee(1, true), 15);',
        '  assert.strictEqual(computeFee(99, true), 15);',
        '  assert.strictEqual(computeFee(100, true), 0);',
        '  assert.strictEqual(computeFee(100, false), 15);',
        '});',
        '',
      ].join('\n'),
      'utf8'
    );

    const strongReport = await runMutationTesting({
      rootDir: dir,
      targets: ['src/clamp.mjs'],
      maxMutants: 12,
      minMutationScore: 85,
      concurrency: 2,
    });
    assert.strictEqual(strongReport.baselinePassed, true);
    assert.ok(strongReport.mutationScore >= 85);
    assert.strictEqual(strongReport.passed, true);
  } finally {
    removeSandboxCopy(dir);
  }
});

test('handles failing baseline tests gracefully in mutation runner', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testlens-mut-fail-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'a.mjs'),
      'export function add(a, b) { return a + b; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'test', 'a.test.mjs'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; test('fails', () => assert.strictEqual(1, 2));\n",
      'utf8'
    );

    const rep = await runMutationTesting({
      rootDir: dir,
      testCmd: 'node --test test/a.test.mjs',
      maxMutants: 5,
    });
    assert.strictEqual(rep.baselinePassed, false);
    assert.strictEqual(rep.passed, false);
  } finally {
    removeSandboxCopy(dir);
  }
});
