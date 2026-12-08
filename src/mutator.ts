import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { discoverProjectFiles, resolveProjectTestCommand, SKIP_DIRS, TS_JS_EXTENSIONS } from './discovery.js';
import { runCommandAsync, runCommandSync } from './exec.js';
import type {
  MutantKind,
  MutantResult,
  MutantSpec,
  MutateOptions,
  MutationReport,
} from './types.js';

export const VERSION = '0.1.0';

function getLineCol(sf: ts.SourceFile, pos: number): { line: number; column: number } {
  const lc = sf.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, column: lc.character + 1 };
}

function getLineSnippet(text: string, sf: ts.SourceFile, pos: number): string {
  const { line } = sf.getLineAndCharacterOfPosition(pos);
  const starts = sf.getLineStarts();
  const start = starts[line] ?? 0;
  const end = line + 1 < starts.length ? starts[line + 1] : text.length;
  return text.slice(start, end).replace(/\r?\n$/, '').trim();
}

function isStringLikeExpression(node: ts.Expression): boolean {
  if (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateExpression(node)
  ) {
    return true;
  }
  if (ts.isParenthesizedExpression(node)) {
    return isStringLikeExpression(node.expression);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isStringLikeExpression(node.left) || isStringLikeExpression(node.right);
  }
  return false;
}

function isInsideSkippedContext(node: ts.Node): boolean {
  let curr: ts.Node | undefined = node;
  while (curr) {
    if (
      ts.isImportDeclaration(curr) ||
      ts.isExportDeclaration(curr) ||
      ts.isTypeNode(curr) ||
      ts.isInterfaceDeclaration(curr) ||
      ts.isTypeAliasDeclaration(curr) ||
      ts.isEnumDeclaration(curr) ||
      ts.isThrowStatement(curr)
    ) {
      return true;
    }
    if (ts.isCallExpression(curr)) {
      const text = curr.expression.getText();
      if (/^console\.(log|warn|error|info|debug)$/.test(text)) {
        return true;
      }
    }
    curr = curr.parent;
  }
  return false;
}

function isInsideExecutableBody(node: ts.Node): boolean {
  let curr: ts.Node | undefined = node.parent;
  while (curr) {
    if (
      ts.isFunctionDeclaration(curr) ||
      ts.isMethodDeclaration(curr) ||
      ts.isArrowFunction(curr) ||
      ts.isFunctionExpression(curr) ||
      ts.isConstructorDeclaration(curr) ||
      ts.isGetAccessorDeclaration(curr) ||
      ts.isSetAccessorDeclaration(curr)
    ) {
      return true;
    }
    curr = curr.parent;
  }
  return false;
}

const BINARY_SWAPS = new Map<
  ts.SyntaxKind,
  { kind: MutantKind; before: string; after: string }
>([
  [ts.SyntaxKind.EqualsEqualsEqualsToken, { kind: 'equality', before: '===', after: '!==' }],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, { kind: 'equality', before: '!==', after: '===' }],
  [ts.SyntaxKind.EqualsEqualsToken, { kind: 'equality', before: '==', after: '!=' }],
  [ts.SyntaxKind.ExclamationEqualsToken, { kind: 'equality', before: '!=', after: '==' }],
  [ts.SyntaxKind.LessThanToken, { kind: 'relational', before: '<', after: '<=' }],
  [ts.SyntaxKind.LessThanEqualsToken, { kind: 'relational', before: '<=', after: '<' }],
  [ts.SyntaxKind.GreaterThanToken, { kind: 'relational', before: '>', after: '>=' }],
  [ts.SyntaxKind.GreaterThanEqualsToken, { kind: 'relational', before: '>=', after: '>' }],
  [ts.SyntaxKind.AmpersandAmpersandToken, { kind: 'logical', before: '&&', after: '||' }],
  [ts.SyntaxKind.BarBarToken, { kind: 'logical', before: '||', after: '&&' }],
  [ts.SyntaxKind.PlusToken, { kind: 'arithmetic', before: '+', after: '-' }],
  [ts.SyntaxKind.MinusToken, { kind: 'arithmetic', before: '-', after: '+' }],
  [ts.SyntaxKind.AsteriskToken, { kind: 'arithmetic', before: '*', after: '/' }],
  [ts.SyntaxKind.SlashToken, { kind: 'arithmetic', before: '/', after: '*' }],
]);

export function generateMutantsForSource(
  relFile: string,
  sourceText: string,
  options: { lines?: { start: number; end: number }; allowedLines?: Set<number> } = {}
): MutantSpec[] {
  const ext = path.extname(relFile).toLowerCase();
  if (!TS_JS_EXTENSIONS.has(ext)) return [];

  const scriptKind = relFile.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : /\.(js|mjs|cjs|jsx)$/i.test(relFile)
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relFile, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const mutants: MutantSpec[] = [];
  const seenSpans = new Set<string>();

  function pushMutant(
    kind: MutantKind,
    start: number,
    end: number,
    replacement: string,
    operatorBefore: string,
    operatorAfter: string
  ): void {
    const { line, column } = getLineCol(sf, start);
    if (options.lines && (line < options.lines.start || line > options.lines.end)) return;
    if (options.allowedLines && !options.allowedLines.has(line)) return;

    const spanKey = `${start}:${end}:${replacement}`;
    if (seenSpans.has(spanKey)) return;
    seenSpans.add(spanKey);

    const mutatedText = sourceText.slice(0, start) + replacement + sourceText.slice(end);
    const mutatedSf = ts.createSourceFile(relFile, mutatedText, ts.ScriptTarget.Latest, false, scriptKind);
    const snippetBefore = getLineSnippet(sourceText, sf, start);
    const snippetAfter = getLineSnippet(mutatedText, mutatedSf, start);
    const id = `M-${crypto.createHash('sha1').update(`${relFile}:${spanKey}`).digest('hex').slice(0, 8)}`;

    mutants.push({
      id,
      file: relFile,
      line,
      column,
      kind,
      operatorBefore,
      operatorAfter,
      start,
      end,
      replacement,
      snippetBefore,
      snippetAfter,
    });
  }

  function visit(node: ts.Node): void {
    if (isInsideSkippedContext(node)) return;

    if (isInsideExecutableBody(node)) {
      if (ts.isBinaryExpression(node)) {
        const swap = BINARY_SWAPS.get(node.operatorToken.kind);
        if (swap) {
          const skipConcat =
            swap.kind === 'arithmetic' &&
            (isStringLikeExpression(node.left) || isStringLikeExpression(node.right));
          if (!skipConcat) {
            pushMutant(
              swap.kind,
              node.operatorToken.getStart(sf),
              node.operatorToken.getEnd(),
              swap.after,
              swap.before,
              swap.after
            );
          }
        }

        if (
          (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) &&
          ts.isNumericLiteral(node.right) &&
          node.right.text === '0'
        ) {
          pushMutant('boundary-zero', node.right.getStart(sf), node.right.getEnd(), '1', '0', '1');
        }
      }

      if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
        const operandText = node.operand.getText(sf);
        pushMutant(
          'unary-negate',
          node.getStart(sf),
          node.getEnd(),
          `Boolean(${operandText})`,
          `!${operandText}`,
          `Boolean(${operandText})`
        );
      }

      if (
        (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) &&
        node.parent &&
        (ts.isReturnStatement(node.parent) ||
          ts.isConditionalExpression(node.parent) ||
          ts.isBinaryExpression(node.parent) ||
          ts.isVariableDeclaration(node.parent))
      ) {
        const before = node.kind === ts.SyntaxKind.TrueKeyword ? 'true' : 'false';
        const after = before === 'true' ? 'false' : 'true';
        pushMutant('boolean-literal', node.getStart(sf), node.getEnd(), after, before, after);
      }

      if (ts.isIfStatement(node)) {
        const condStart = node.expression.getStart(sf);
        const condEnd = node.expression.getEnd();
        const condText = node.expression.getText(sf).trim();
        if (condText !== 'false' && condText !== 'true') {
          pushMutant('conditional-branch', condStart, condEnd, 'false', `if (${condText})`, 'if (false)');
          pushMutant('conditional-branch', condStart, condEnd, 'true', `if (${condText})`, 'if (true)');
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return mutants;
}

export function applyMutantToSource(sourceText: string, mutant: MutantSpec): string {
  return sourceText.slice(0, mutant.start) + mutant.replacement + sourceText.slice(mutant.end);
}

function getDiffChangedLinesByFile(rootDir: string, diffBase = 'HEAD'): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  const res = runCommandSync(`git diff -U0 ${diffBase}`, rootDir, 10_000);
  if (res.exitCode !== 0) return map;

  let currentFile = '';
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim().replace(/\\/g, '/');
      if (!map.has(currentFile)) map.set(currentFile, new Set());
    } else if (line.startsWith('@@ ') && currentFile) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (m) {
        const start = Number(m[1]);
        const count = m[2] !== undefined ? Number(m[2]) : 1;
        const set = map.get(currentFile)!;
        for (let k = 0; k < count; k++) {
          set.add(start + k);
        }
      }
    }
  }
  return map;
}

function selectMutantsEvenly(mutants: MutantSpec[], maxMutants: number): MutantSpec[] {
  if (mutants.length <= maxMutants) return mutants;
  const selected: MutantSpec[] = [];
  const step = mutants.length / maxMutants;
  for (let i = 0; i < maxMutants; i++) {
    const idx = Math.min(mutants.length - 1, Math.floor(i * step));
    selected.push(mutants[idx]);
  }
  return selected;
}

export function createSandboxCopy(rootDir: string): string {
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'testlens-sandbox-'));

  function copyRecursive(srcDir: string, dstDir: string): void {
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const srcPath = path.join(srcDir, entry.name);
      const dstPath = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true });
        copyRecursive(srcPath, dstPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, dstPath);
      }
    }
  }

  copyRecursive(rootDir, sandboxRoot);

  const srcNodeModules = path.join(rootDir, 'node_modules');
  const dstNodeModules = path.join(sandboxRoot, 'node_modules');
  if (fs.existsSync(srcNodeModules) && !fs.existsSync(dstNodeModules)) {
    fs.symlinkSync(srcNodeModules, dstNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
  }

  return sandboxRoot;
}

export function removeSandboxCopy(sandboxRoot: string): void {
  const dstNodeModules = path.join(sandboxRoot, 'node_modules');
  try {
    if (fs.existsSync(dstNodeModules)) {
      const stat = fs.lstatSync(dstNodeModules);
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(dstNodeModules);
      }
    }
  } catch {
    // Ignore symlink cleanup error and proceed to recursive removal.
  }
  try {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of temp directory.
  }
}

function looksLikeCompileError(output: string): boolean {
  return /error TS\d+:|SyntaxError:|Cannot find name\b|Type '.*' is not assignable to type/i.test(output);
}

export async function runMutationTesting(options: MutateOptions): Promise<MutationReport> {
  const startedAt = Date.now();
  const rootDir = path.resolve(options.rootDir);
  const testCmd = resolveProjectTestCommand(rootDir, options.testCmd);
  const maxMutants = options.maxMutants ?? 30;
  const minMutationScore = options.minMutationScore ?? 60;
  const concurrency = Math.max(1, Math.min(6, options.concurrency ?? 2));

  const discovered = discoverProjectFiles(rootDir, {
    diffOnly: false,
  });

  let targetSourceFiles = discovered.sourceFiles.filter((f) => TS_JS_EXTENSIONS.has(path.extname(f).toLowerCase()));
  if (options.targets && options.targets.length > 0) {
    const requested = new Set(
      options.targets.map((t) =>
        path.relative(rootDir, path.resolve(rootDir, t)).replace(/\\/g, '/')
      )
    );
    targetSourceFiles = targetSourceFiles.filter((f) => requested.has(f));
  }

  let diffLinesByFile: Map<string, Set<number>> | null = null;
  if (options.diffOnly) {
    diffLinesByFile = getDiffChangedLinesByFile(rootDir, options.diffBase || 'HEAD');
    targetSourceFiles = targetSourceFiles.filter((f) => (diffLinesByFile?.get(f)?.size ?? 0) > 0);
  }

  const allMutants: MutantSpec[] = [];
  const originalContentByFile = new Map<string, string>();

  for (const relFile of targetSourceFiles) {
    const absPath = path.join(rootDir, relFile);
    let sourceText = '';
    try {
      sourceText = fs.readFileSync(absPath, 'utf8');
    } catch {
      continue;
    }
    originalContentByFile.set(relFile, sourceText);
    const allowedLines = diffLinesByFile ? diffLinesByFile.get(relFile) : undefined;
    const generated = generateMutantsForSource(relFile, sourceText, {
      lines: options.lines,
      allowedLines,
    });
    allMutants.push(...generated);
  }

  const selectedMutants = selectMutantsEvenly(allMutants, maxMutants);

  if (options.listOnly) {
    return {
      tool: 'testlens',
      version: VERSION,
      rootDir,
      testCmd,
      passed: true,
      baselinePassed: true,
      baselineExitCode: 0,
      baselineDurationMs: 0,
      mutationScore: 100,
      minMutationScore,
      totalGenerated: allMutants.length,
      evaluatedMutants: selectedMutants.length,
      killed: 0,
      survived: 0,
      timeout: 0,
      compileErrors: 0,
      errors: 0,
      results: selectedMutants.map((mutant) => ({
        mutant,
        status: 'survived',
        durationMs: 0,
        exitCode: null,
      })),
      durationMs: Date.now() - startedAt,
    };
  }

  // Create initial sandbox and run baseline tests first
  const sandboxes: string[] = [];
  try {
    const primarySandbox = createSandboxCopy(rootDir);
    sandboxes.push(primarySandbox);

    const baselineTimeout = options.timeoutMs ?? 60_000;
    const baseline = await runCommandAsync(testCmd, primarySandbox, baselineTimeout);
    const baselinePassed = !baseline.timedOut && baseline.exitCode === 0;

    if (!baselinePassed || selectedMutants.length === 0) {
      return {
        tool: 'testlens',
        version: VERSION,
        rootDir,
        testCmd,
        passed: false,
        baselinePassed,
        baselineExitCode: baseline.exitCode,
        baselineDurationMs: baseline.durationMs,
        mutationScore: 0,
        minMutationScore,
        totalGenerated: allMutants.length,
        evaluatedMutants: 0,
        killed: 0,
        survived: 0,
        timeout: 0,
        compileErrors: 0,
        errors: baselinePassed ? 0 : 1,
        results: [],
        durationMs: Date.now() - startedAt,
      };
    }

    const mutantTimeout = options.timeoutMs ?? Math.max(12_000, baseline.durationMs * 4);
    const workerCount = Math.min(concurrency, selectedMutants.length);
    for (let i = 1; i < workerCount; i++) {
      sandboxes.push(createSandboxCopy(rootDir));
    }

    const results: MutantResult[] = new Array(selectedMutants.length);
    let cursor = 0;

    async function worker(sandboxRoot: string): Promise<void> {
      while (true) {
        const idx = cursor++;
        if (idx >= selectedMutants.length) break;

        const mutant = selectedMutants[idx];
        const origText = originalContentByFile.get(mutant.file);
        if (origText === undefined) {
          results[idx] = {
            mutant,
            status: 'error',
            durationMs: 0,
            exitCode: 1,
            diagnostic: `Original content missing for ${mutant.file}`,
          };
          continue;
        }

        const sandboxTarget = path.join(sandboxRoot, mutant.file);
        const mutatedText = applyMutantToSource(origText, mutant);

        try {
          fs.writeFileSync(sandboxTarget, mutatedText, 'utf8');
          const res = await runCommandAsync(testCmd, sandboxRoot, mutantTimeout);
          const combined = `${res.stdout}\n${res.stderr}`.trim();

          if (res.timedOut) {
            results[idx] = {
              mutant,
              status: 'timeout',
              durationMs: res.durationMs,
              exitCode: null,
              diagnostic: 'Mutant execution timed out (classified as killed)',
            };
          } else if (res.exitCode === 0) {
            results[idx] = {
              mutant,
              status: 'survived',
              durationMs: res.durationMs,
              exitCode: 0,
              diagnostic: 'Test suite passed with this mutant active',
            };
          } else if (looksLikeCompileError(combined)) {
            results[idx] = {
              mutant,
              status: 'compile-error',
              durationMs: res.durationMs,
              exitCode: res.exitCode,
              diagnostic: combined.slice(-500),
            };
          } else {
            results[idx] = {
              mutant,
              status: 'killed',
              durationMs: res.durationMs,
              exitCode: res.exitCode,
              diagnostic: combined.slice(-400),
            };
          }
        } catch (err) {
          results[idx] = {
            mutant,
            status: 'error',
            durationMs: 0,
            exitCode: 1,
            diagnostic: err instanceof Error ? err.message : String(err),
          };
        } finally {
          fs.writeFileSync(sandboxTarget, origText, 'utf8');
        }
      }
    }

    await Promise.all(sandboxes.map((sb) => worker(sb)));

    let killed = 0;
    let survived = 0;
    let timeout = 0;
    let compileErrors = 0;
    let errors = 0;

    for (const r of results) {
      if (r.status === 'killed') killed++;
      else if (r.status === 'survived') survived++;
      else if (r.status === 'timeout') timeout++;
      else if (r.status === 'compile-error') compileErrors++;
      else errors++;
    }

    const effective = killed + survived + timeout;
    const mutationScore = effective > 0 ? Math.round(((killed + timeout) / effective) * 100) : 0;
    const passed = effective > 0 && mutationScore >= minMutationScore;

    return {
      tool: 'testlens',
      version: VERSION,
      rootDir,
      testCmd,
      passed,
      baselinePassed: true,
      baselineExitCode: baseline.exitCode,
      baselineDurationMs: baseline.durationMs,
      mutationScore,
      minMutationScore,
      totalGenerated: allMutants.length,
      evaluatedMutants: results.length,
      killed,
      survived,
      timeout,
      compileErrors,
      errors,
      results,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    for (const sb of sandboxes) {
      removeSandboxCopy(sb);
    }
  }
}
