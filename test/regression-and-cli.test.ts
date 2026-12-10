import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAudit, VERSION } from '../src/audit.js';
import { getHelpText, main, parseCliArgs } from '../src/cli.js';
import { runBuiltInDemo } from '../src/demo.js';
import { runCommandSync } from '../src/exec.js';
import { formatAuditAsSarif, formatAuditReport } from '../src/formatters.js';
import { runGate } from '../src/gate.js';
import { removeSandboxCopy } from '../src/mutator.js';
import { verifyRegressionRepro } from '../src/regression.js';

test('verifyRegressionRepro distinguishes real RED->GREEN fixes from ALWAYS_GREEN_THEATER', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testlens-repro-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fixtures'), { recursive: true });

    // Pre-fix buggy parser that ignores trailing minus
    fs.writeFileSync(
      path.join(dir, 'fixtures', 'parser.before.mjs'),
      'export function parsePort(raw) { return Number(raw); }\n',
      'utf8'
    );
    // Fixed parser rejecting negative or non-integer ports
    fs.writeFileSync(
      path.join(dir, 'src', 'parser.mjs'),
      'export function parsePort(raw) { const n = Number(raw); if (!Number.isInteger(n) || n <= 0) throw new Error("invalid port"); return n; }\n',
      'utf8'
    );

    // Real regression test that fails on buggy baseline and passes on fixed HEAD
    fs.writeFileSync(
      path.join(dir, 'test', 'repro.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { parsePort } from '../src/parser.mjs';",
        '',
        "test('rejects negative port regression', () => {",
        "  assert.throws(() => parsePort('-1'), /invalid port/);",
        '});',
        '',
      ].join('\n'),
      'utf8'
    );

    const verified = await verifyRegressionRepro({
      rootDir: dir,
      testCmd: 'node --test test/repro.test.mjs',
      targetFile: 'src/parser.mjs',
      beforeFile: 'fixtures/parser.before.mjs',
    });
    assert.strictEqual(verified.passed, true);
    assert.strictEqual(verified.verdict, 'RED_TO_GREEN_VERIFIED');
    assert.notStrictEqual(verified.baselineExitCode, 0);
    assert.strictEqual(verified.headExitCode, 0);

    // Theater regression test that passes even against the buggy baseline
    fs.writeFileSync(
      path.join(dir, 'test', 'repro.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { parsePort } from '../src/parser.mjs';",
        '',
        "test('theater test only checks happy port 8080', () => {",
        "  assert.strictEqual(parsePort('8080'), 8080);",
        '});',
        '',
      ].join('\n'),
      'utf8'
    );

    const theater = await verifyRegressionRepro({
      rootDir: dir,
      testCmd: 'node --test test/repro.test.mjs',
      targetFile: 'src/parser.mjs',
      beforeFile: 'fixtures/parser.before.mjs',
    });
    assert.strictEqual(theater.passed, false);
    assert.strictEqual(theater.verdict, 'ALWAYS_GREEN_THEATER');
    assert.strictEqual(theater.baselineExitCode, 0);
  } finally {
    removeSandboxCopy(dir);
  }
});

test('verifyRegressionRepro supports git baseline commits (HEAD~1)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testlens-git-repro-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    assert.strictEqual(runCommandSync('git init -b main', dir).exitCode, 0);
    assert.strictEqual(runCommandSync('git config user.name test', dir).exitCode, 0);
    assert.strictEqual(runCommandSync('git config user.email test@example.com', dir).exitCode, 0);

    fs.writeFileSync(
      path.join(dir, 'src', 'discount.mjs'),
      'export function discount(p) { return p; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'test', 'discount.test.mjs'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { discount } from '../src/discount.mjs'; test('base', () => assert.strictEqual(discount(100), 100));\n",
      'utf8'
    );
    assert.strictEqual(runCommandSync('git add -A', dir).exitCode, 0);
    assert.strictEqual(runCommandSync('git commit -m "init buggy"', dir).exitCode, 0);

    // Apply fix + regression test on HEAD
    fs.writeFileSync(
      path.join(dir, 'src', 'discount.mjs'),
      'export function discount(p) { if (p < 0) throw new Error("neg"); return p * 0.9; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'test', 'discount.test.mjs'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { discount } from '../src/discount.mjs'; test('applies 10% and rejects neg', () => { assert.strictEqual(discount(100), 90); assert.throws(() => discount(-1), /neg/); });\n",
      'utf8'
    );
    assert.strictEqual(runCommandSync('git add -A', dir).exitCode, 0);
    assert.strictEqual(runCommandSync('git commit -m "fix discount"', dir).exitCode, 0);

    const res = await verifyRegressionRepro({
      rootDir: dir,
      baselineRef: 'HEAD~1',
      testCmd: 'node --test test/discount.test.mjs',
    });
    assert.strictEqual(res.passed, true);
    assert.strictEqual(res.verdict, 'RED_TO_GREEN_VERIFIED');
    assert.deepStrictEqual(res.restoredFiles, ['src/discount.mjs']);
  } finally {
    removeSandboxCopy(dir);
  }
});

test('formats SARIF 2.1.0, Markdown, and executes built-in demo cleanly', async () => {
  const demo = await runBuiltInDemo(false);
  assert.strictEqual(demo.passed, true);
  assert.ok(demo.output.includes('Green Test Theater'));
  assert.ok(demo.output.includes('Hardened Test Suite'));

  const sarifRaw = formatAuditAsSarif(
    runAudit({
      rootDir: process.cwd(),
      failOn: 'high',
      minScore: 80,
    })
  );
  const sarif = JSON.parse(sarifRaw) as {
    version: string;
    runs: Array<{ tool: { driver: { name: string; rules: unknown[] } }; results: unknown[] }>;
  };
  assert.strictEqual(sarif.version, '2.1.0');
  assert.strictEqual(sarif.runs[0].tool.driver.name, 'testlens');
  assert.ok(sarif.runs[0].tool.driver.rules.length >= 10);

  const md = formatAuditReport(
    runAudit({ rootDir: process.cwd(), failOn: 'high', minScore: 80 }),
    'markdown',
    false
  );
  assert.ok(md.includes('## testlens Audit Report'));
});

test('CLI help and version aliases print their requested output', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  for (const [flag, expected] of [
    ['-h', getHelpText()], ['--help', getHelpText()], ['-v', VERSION], ['--version', VERSION],
  ]) {
    assert.strictEqual(await main(['audit', flag]), 0, flag);
    assert.deepStrictEqual(log.mock.calls.at(-1)?.arguments, [expected], flag);
  }
  assert.strictEqual(log.mock.callCount(), 4);
});

test('CLI accepts both value forms and retains repeated flags in order', () => {
  const separated = parseCliArgs(['audit', '--format', 'json', '--min-score', '80']);
  const inline = parseCliArgs(['audit', '--format=json', '--min-score=80']);
  assert.deepStrictEqual(inline, separated);
  assert.strictEqual(inline.flags.get('format'), 'json');
  assert.strictEqual(inline.flags.get('min-score'), '80');

  for (const key of ['file', 'target', 'test-file']) {
    const parsed = parseCliArgs(['mutate', `--${key}=first.ts`, `--${key}`, 'second.ts', 'project']);
    assert.deepStrictEqual(parsed.flags.get(key), ['first.ts', 'second.ts'], key);
    assert.deepStrictEqual(parsed.positionals, ['project'], key);
  }
});

test('CLI boolean flags leave the following project directory positional', () => {
  for (const key of ['no-color', 'diff', 'list-only', 'mutate', 'no-source-coverage']) {
    const parsed = parseCliArgs(['audit', `--${key}`, 'project']);
    assert.strictEqual(parsed.flags.get(key), true, key);
    assert.deepStrictEqual(parsed.positionals, ['project'], key);
  }
});

test('CLI rejects unsupported output formats in either value form', async (t) => {
  const error = t.mock.method(console, 'error', () => {});
  for (const flags of [['--format=xml'], ['--format', 'xml']]) {
    assert.strictEqual(await main(['audit', ...flags]), 2);
    assert.match(String(error.mock.calls.at(-1)?.arguments[0]), /xml/);
  }
});

test('CLI arg parsing, unknown command, and self-audit gate', async () => {
  const parsed = parseCliArgs([
    'audit',
    '.',
    '--format',
    'sarif',
    '--fail-on=critical',
    '--min-score',
    '85',
    '--no-color',
    '--file',
    'test/a.ts',
    '--file',
    'test/b.ts',
  ]);
  assert.strictEqual(parsed.command, 'audit');
  assert.strictEqual(parsed.flags.get('format'), 'sarif');
  assert.strictEqual(parsed.flags.get('fail-on'), 'critical');
  assert.strictEqual(parsed.flags.get('no-color'), true);
  assert.deepStrictEqual(parsed.flags.get('file'), ['test/a.ts', 'test/b.ts']);

  assert.ok(getHelpText().includes('testlens audit'));
  assert.strictEqual(await main(['unknown-subcmd']), 2);

  const gate = await runGate({
    rootDir: process.cwd(),
    failOn: 'high',
    minScore: 80,
    runMutation: false,
  });
  assert.strictEqual(gate.passed, true);
  assert.strictEqual(gate.audit.passed, true);
  assert.ok(gate.audit.score >= 85);
});
