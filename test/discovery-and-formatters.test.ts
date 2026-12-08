import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  discoverProjectFiles,
  getGitChangedFiles,
  isSourceFilePath,
  isTestFilePath,
  resolveProjectTestCommand,
} from '../src/discovery.js';
import { runCommandAsync, runCommandSync } from '../src/exec.js';
import {
  formatGateReport,
  formatMutationReport,
  formatVerifyReproResult,
} from '../src/formatters.js';
import { createSandboxCopy, removeSandboxCopy } from '../src/mutator.js';
import {
  analyzeSourceCoverage,
  extractPythonSourceSymbols,
  extractTsSourceSymbols,
} from '../src/source-coverage.js';
import type { GateReport, MutationReport, RegressionVerifyResult } from '../src/types.js';

test('discovery classifies test/source paths and resolves direct test commands', () => {
  assert.strictEqual(isTestFilePath('test/foo.test.ts'), true);
  assert.strictEqual(isTestFilePath('tests/test_bar.py'), true);
  assert.strictEqual(isTestFilePath('tests/conftest.py'), false);
  assert.strictEqual(isSourceFilePath('src/engine.ts'), true);
  assert.strictEqual(isSourceFilePath('src/types.d.ts'), false);
  assert.strictEqual(isSourceFilePath('vitest.config.ts'), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testlens-disc-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'core.ts'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'test', 'core.test.ts'), 'test("ok", () => {});\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { test: 'node --test dist-test/*.js' } }),
      'utf8'
    );

    const discovered = discoverProjectFiles(dir);
    assert.deepStrictEqual(discovered.sourceFiles, ['src/core.ts']);
    assert.deepStrictEqual(discovered.testFiles, ['test/core.test.ts']);
    assert.strictEqual(resolveProjectTestCommand(dir), 'node --test dist-test/*.js');

    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { test: 'npm run build && node --test' } }),
      'utf8'
    );
    assert.strictEqual(resolveProjectTestCommand(dir), 'npm test');
    assert.strictEqual(resolveProjectTestCommand(dir, 'pytest -q'), 'pytest -q');

    const changed = getGitChangedFiles(dir);
    assert.strictEqual(changed.size, 0);
  } finally {
    removeSandboxCopy(dir);
  }
});

test('exec async command runner, sandbox copy, and source symbol extractors work accurately', async () => {
  const out = await runCommandAsync('node -e "process.stdout.write(\'ok\')"', process.cwd(), 5000);
  assert.strictEqual(out.exitCode, 0);
  assert.strictEqual(out.stdout, 'ok');
  assert.strictEqual(out.timedOut, false);

  const syncOut = runCommandSync('node -e "process.exit(0)"', process.cwd(), 5000);
  assert.strictEqual(syncOut.exitCode, 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testlens-sym-'));
  let sandbox = '';
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export function hi() { return 1; }\n', 'utf8');
    sandbox = createSandboxCopy(dir);
    assert.strictEqual(fs.existsSync(path.join(sandbox, 'src', 'app.ts')), true);

    const tsSyms = extractTsSourceSymbols(
      'src/calc.ts',
      'export function run(x: number) { if (x < 0) throw new Error("bad"); return x * 2; }'
    );
    assert.strictEqual(tsSyms.length, 1);
    assert.strictEqual(tsSyms[0].symbol, 'run');
    assert.strictEqual(tsSyms[0].branchCount, 1);
    assert.strictEqual(tsSyms[0].throwCount, 1);

    const pySyms = extractPythonSourceSymbols(
      'app/calc.py',
      'def run(x):\n    if x < 0:\n        raise ValueError("bad")\n    return x * 2\n'
    );
    assert.strictEqual(pySyms.length, 1);
    assert.strictEqual(pySyms[0].symbol, 'run');
    assert.strictEqual(pySyms[0].throwCount, 1);

    fs.writeFileSync(
      path.join(dir, 'src', 'calc.ts'),
      'export function run(x: number) { if (x < 0) throw new Error("bad"); return x * 2; }',
      'utf8'
    );
    const cov = analyzeSourceCoverage(dir, ['src/calc.ts'], new Map());
    assert.strictEqual(cov.symbols.length, 1);
    assert.strictEqual(cov.findings[0].ruleId, 'TL-UNCOV-001');
  } finally {
    if (sandbox) removeSandboxCopy(sandbox);
    removeSandboxCopy(dir);
  }
});

test('formats mutation, verify-repro, and gate reports in text and markdown', () => {
  const mutReport: MutationReport = {
    tool: 'testlens',
    version: '0.1.0',
    rootDir: '.',
    testCmd: 'node --test',
    passed: false,
    baselinePassed: true,
    baselineExitCode: 0,
    baselineDurationMs: 25,
    mutationScore: 50,
    minMutationScore: 75,
    totalGenerated: 2,
    evaluatedMutants: 2,
    killed: 1,
    survived: 1,
    timeout: 0,
    compileErrors: 0,
    errors: 0,
    results: [
      {
        mutant: {
          id: 'M-1234',
          file: 'src/a.ts',
          line: 4,
          column: 7,
          kind: 'relational',
          operatorBefore: '>',
          operatorAfter: '>=',
          start: 10,
          end: 11,
          replacement: '>=',
          snippetBefore: 'if (x > 10)',
          snippetAfter: 'if (x >= 10)',
        },
        status: 'survived',
        durationMs: 20,
        exitCode: 0,
      },
    ],
    durationMs: 50,
  };

  const mutText = formatMutationReport(mutReport, 'text', false);
  const mutMd = formatMutationReport(mutReport, 'markdown', false);
  assert.ok(mutText.includes('Mutation Score 50%'));
  assert.ok(mutText.includes('[SURVIVED] M-1234'));
  assert.ok(mutMd.includes('Surviving Mutants'));

  const repro: RegressionVerifyResult = {
    tool: 'testlens',
    version: '0.1.0',
    rootDir: '.',
    passed: true,
    verdict: 'RED_TO_GREEN_VERIFIED',
    testCmd: 'node --test',
    baselineSource: 'HEAD~1',
    restoredFiles: ['src/a.ts'],
    baselineExitCode: 1,
    headExitCode: 0,
    baselineDurationMs: 20,
    headDurationMs: 20,
    diagnosis: 'Verified RED -> GREEN',
    durationMs: 40,
  };
  const reproText = formatVerifyReproResult(repro, 'text', false);
  assert.ok(reproText.includes('RED_TO_GREEN_VERIFIED'));

  const gate: GateReport = {
    tool: 'testlens',
    version: '0.1.0',
    passed: false,
    audit: {
      tool: 'testlens',
      version: '0.1.0',
      rootDir: '.',
      passed: true,
      score: 100,
      grade: 'A',
      failOn: 'high',
      minScore: 70,
      summary: {
        totalTestFiles: 1,
        totalSourceFiles: 1,
        totalTestCases: 1,
        skippedTests: 0,
        focusedTests: 0,
        assertionlessTests: 0,
        strongAssertions: 2,
        weakAssertions: 0,
        mockAssertions: 0,
        averageOracleDensity: 4,
        mockToBehaviorRatio: 0,
        exportedSymbols: 1,
        coveredExportedSymbols: 1,
        countsBySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
      },
      testCases: [],
      sourceSymbols: [],
      findings: [],
      durationMs: 10,
    },
    mutation: mutReport,
    durationMs: 60,
  };
  const gateText = formatGateReport(gate, 'text', false);
  assert.ok(gateText.includes('GATE FAIL'));
});
