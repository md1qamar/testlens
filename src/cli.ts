#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAudit, VERSION } from './audit.js';
import { runBuiltInDemo } from './demo.js';
import {
  formatAuditReport,
  formatGateReport,
  formatMutationReport,
  formatVerifyReproResult,
} from './formatters.js';
import { runGate } from './gate.js';
import { runMutationTesting } from './mutator.js';
import { verifyRegressionRepro } from './regression.js';
import type { OutputFormat, Severity } from './types.js';

export interface ParsedCli {
  command: string;
  positionals: string[];
  flags: Map<string, string | boolean | string[]>;
}

const MULTI_VALUE_FLAGS = new Set(['target', 'file', 'test-file']);

export function parseCliArgs(argv: string[]): ParsedCli {
  const flags = new Map<string, string | boolean | string[]>();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      flags.set('help', true);
      continue;
    }
    if (arg === '--version' || arg === '-v') {
      flags.set('version', true);
      continue;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      let key = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
      let val: string | boolean = true;
      if (eqIdx >= 0) {
        val = arg.slice(eqIdx + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        const booleanOnly = new Set([
          'no-color',
          'diff',
          'list-only',
          'mutate',
          'no-source-coverage',
        ]);
        if (!booleanOnly.has(key)) {
          val = argv[++i];
        }
      }

      if (key === 'no-color') {
        flags.set('no-color', true);
      } else if (MULTI_VALUE_FLAGS.has(key) && typeof val === 'string') {
        const prev = (flags.get(key) as string[] | undefined) || [];
        prev.push(val);
        flags.set(key, prev);
      } else {
        flags.set(key, val);
      }
      continue;
    }

    positionals.push(arg);
  }

  const command = positionals[0] || 'help';
  return { command, positionals: positionals.slice(1), flags };
}

function getStringFlag(flags: ParsedCli['flags'], key: string): string | undefined {
  const v = flags.get(key);
  return typeof v === 'string' ? v : undefined;
}

function getArrayFlag(flags: ParsedCli['flags'], key: string): string[] | undefined {
  const v = flags.get(key);
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return [v];
  return undefined;
}

function getNumberFlag(flags: ParsedCli['flags'], key: string): number | undefined {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function parseLinesRange(raw?: string): { start: number; end: number } | undefined {
  if (!raw) return undefined;
  const m = /^(\d+)-(\d+)$/.exec(raw.trim());
  if (!m) return undefined;
  return { start: Number(m[1]), end: Number(m[2]) };
}

function writeOutIfRequested(outPath: string | undefined, content: string): void {
  if (!outPath) return;
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content + '\n', 'utf8');
}

export function getHelpText(): string {
  return [
    `testlens v${VERSION} — Zero-LLM Test Quality & AST Mutation Oracle Analyzer`,
    '',
    'Usage:',
    '  testlens audit [dir] [options]          Audit test suites for test theater, weak oracles & uncovered exports',
    '  testlens mutate [dir] [options]         Run isolated AST mutation testing on JS/TS source files',
    '  testlens verify-repro [dir] [options]   Verify a regression test fails on pre-fix code and passes on HEAD',
    '  testlens gate [dir] [options]           Run combined static audit + optional AST mutation CI gate',
    '  testlens demo [--no-color]              Run self-contained test-theater vs hardened-suite showcase',
    '',
    'Audit / Gate Options:',
    '  --format text|json|sarif|markdown       Output format (default: text)',
    '  --fail-on critical|high|medium|low      Minimum finding severity that fails gate (default: high)',
    '  --min-score <0-100>                     Minimum Test Integrity score to pass (default: 70)',
    '  --diff                                  Restrict audit/mutation to git-changed files/lines',
    '  --file <path>                           Specific test file or directory to audit (repeatable)',
    '  --no-source-coverage                    Skip cross-referencing exported source symbols',
    '  --out <path>                            Write formatted output to file in addition to stdout',
    '',
    'Mutation Options:',
    '  --target <file>                         Source file to mutate (repeatable; defaults to all src files)',
    '  --test-cmd "<cmd>"                      Test runner command (auto-detected from package.json)',
    '  --max-mutants <n>                       Cap evaluated mutants (default: 30)',
    '  --min-mutation-score <0-100>            Minimum mutation kill score % to pass (default: 60)',
    '  --concurrency <1-6>                     Parallel isolated temp sandboxes (default: 2)',
    '  --timeout-ms <ms>                       Timeout per mutant run',
    '  --lines <start-end>                     Restrict mutations to line range',
    '  --list-only                             List generated AST mutants without executing tests',
    '',
    'Regression Repro Options:',
    '  --baseline <git-ref>                    Git ref for pre-fix source baseline (default: HEAD~1)',
    '  --target-file <rel> --before-file <p>   Compare working file against an explicit pre-fix file',
    '  --test-cmd "<cmd>"                      Command running the regression test',
    '  --test-file <rel>                       Explicit test file path not to revert from baseline',
    '',
    'General:',
    '  --no-color                              Disable ANSI colors',
    '  -h, --help                              Show help',
    '  -v, --version                           Show version',
  ].join('\n');
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const parsed = parseCliArgs(argv);
  const { command, positionals, flags } = parsed;
  const color = !flags.has('no-color') && !process.env.NO_COLOR;

  if (flags.has('version')) {
    console.log(VERSION);
    return 0;
  }

  if (flags.has('help') || command === 'help') {
    console.log(getHelpText());
    return 0;
  }

  const format = (getStringFlag(flags, 'format') || 'text') as OutputFormat;
  if (!['text', 'json', 'sarif', 'markdown'].includes(format)) {
    console.error(`Unsupported format: ${format}`);
    return 2;
  }

  const outPath = getStringFlag(flags, 'out');
  const rootDir = path.resolve(positionals[0] || process.cwd());

  if (command === 'audit') {
    const failOn = (getStringFlag(flags, 'fail-on') || 'high') as Severity;
    const minScore = getNumberFlag(flags, 'min-score') ?? 70;
    const files = getArrayFlag(flags, 'file');
    const report = runAudit({
      rootDir,
      files,
      diffOnly: flags.has('diff'),
      diffBase: getStringFlag(flags, 'diff-base'),
      includeSourceCoverage: flags.has('no-source-coverage') ? false : undefined,
      failOn,
      minScore,
    });
    const rendered = formatAuditReport(report, format, color);
    console.log(rendered);
    writeOutIfRequested(outPath, rendered);
    return report.passed ? 0 : 1;
  }

  if (command === 'mutate') {
    const targets = getArrayFlag(flags, 'target');
    const report = await runMutationTesting({
      rootDir,
      targets,
      testCmd: getStringFlag(flags, 'test-cmd'),
      maxMutants: getNumberFlag(flags, 'max-mutants'),
      minMutationScore: getNumberFlag(flags, 'min-mutation-score'),
      concurrency: getNumberFlag(flags, 'concurrency'),
      timeoutMs: getNumberFlag(flags, 'timeout-ms'),
      diffOnly: flags.has('diff'),
      diffBase: getStringFlag(flags, 'diff-base'),
      lines: parseLinesRange(getStringFlag(flags, 'lines')),
      listOnly: flags.has('list-only'),
    });
    const mutFormat = format === 'sarif' ? 'json' : format;
    const rendered = formatMutationReport(report, mutFormat, color);
    console.log(rendered);
    writeOutIfRequested(outPath, rendered);
    return report.passed ? 0 : 1;
  }

  if (command === 'verify-repro') {
    const testCmd = getStringFlag(flags, 'test-cmd') || '';
    const res = await verifyRegressionRepro({
      rootDir,
      testCmd,
      baselineRef: getStringFlag(flags, 'baseline'),
      targetFile: getStringFlag(flags, 'target-file'),
      beforeFile: getStringFlag(flags, 'before-file'),
      testFiles: getArrayFlag(flags, 'test-file'),
      timeoutMs: getNumberFlag(flags, 'timeout-ms'),
    });
    const rendered = formatVerifyReproResult(res, format === 'json' ? 'json' : 'text', color);
    console.log(rendered);
    writeOutIfRequested(outPath, rendered);
    return res.passed ? 0 : 1;
  }

  if (command === 'gate') {
    const report = await runGate({
      rootDir,
      failOn: (getStringFlag(flags, 'fail-on') || 'high') as Severity,
      minScore: getNumberFlag(flags, 'min-score') ?? 70,
      minMutationScore: getNumberFlag(flags, 'min-mutation-score') ?? 60,
      mutateTargets: getArrayFlag(flags, 'target'),
      testCmd: getStringFlag(flags, 'test-cmd'),
      maxMutants: getNumberFlag(flags, 'max-mutants'),
      runMutation: flags.has('mutate'),
      diffOnly: flags.has('diff'),
    });
    const rendered = formatGateReport(report, format, color);
    console.log(rendered);
    writeOutIfRequested(outPath, rendered);
    return report.passed ? 0 : 1;
  }

  if (command === 'demo') {
    const demo = await runBuiltInDemo(color);
    console.log(demo.output);
    return demo.passed ? 0 : 1;
  }

  console.error(`Unknown command: ${command}\n`);
  console.error(getHelpText());
  return 2;
}

const isDirectCli = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isDirectCli) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('testlens error:', err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
