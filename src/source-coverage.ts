import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { Finding, SourceSymbolInfo } from './types.js';

function countComplexity(node: ts.Node): { branchCount: number; throwCount: number } {
  let branchCount = 0;
  let throwCount = 0;

  function visit(n: ts.Node): void {
    if (
      ts.isIfStatement(n) ||
      ts.isConditionalExpression(n) ||
      ts.isCaseClause(n) ||
      ts.isWhileStatement(n) ||
      ts.isForStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isCatchClause(n)
    ) {
      branchCount++;
    } else if (ts.isBinaryExpression(n)) {
      const k = n.operatorToken.kind;
      if (k === ts.SyntaxKind.AmpersandAmpersandToken || k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.QuestionQuestionToken) {
        branchCount++;
      }
    } else if (ts.isThrowStatement(n)) {
      throwCount++;
    }
    ts.forEachChild(n, visit);
  }
  visit(node);
  return { branchCount, throwCount };
}

function hasExportModifier(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

export function extractTsSourceSymbols(relFile: string, content: string): SourceSymbolInfo[] {
  const scriptKind = relFile.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : /\.(js|mjs|cjs)$/i.test(relFile)
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;
  const language: SourceSymbolInfo['language'] = /\.(js|mjs|cjs|jsx)$/i.test(relFile) ? 'javascript' : 'typescript';
  const sf = ts.createSourceFile(relFile, content, ts.ScriptTarget.Latest, true, scriptKind);
  const symbols: SourceSymbolInfo[] = [];

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && hasExportModifier(stmt) && stmt.body) {
      const lc = sf.getLineAndCharacterOfPosition(stmt.getStart(sf));
      const { branchCount, throwCount } = countComplexity(stmt.body);
      symbols.push({
        symbol: stmt.name.text,
        kind: 'function',
        language,
        file: relFile,
        line: lc.line + 1,
        exported: true,
        branchCount,
        throwCount,
        matchedTestFiles: [],
        hasNegativeTest: false,
      });
    } else if (ts.isClassDeclaration(stmt) && stmt.name && hasExportModifier(stmt)) {
      const lc = sf.getLineAndCharacterOfPosition(stmt.getStart(sf));
      const { branchCount, throwCount } = countComplexity(stmt);
      symbols.push({
        symbol: stmt.name.text,
        kind: 'class',
        language,
        file: relFile,
        line: lc.line + 1,
        exported: true,
        branchCount,
        throwCount,
        matchedTestFiles: [],
        hasNegativeTest: false,
      });
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          const lc = sf.getLineAndCharacterOfPosition(decl.getStart(sf));
          const { branchCount, throwCount } = countComplexity(decl.initializer.body);
          symbols.push({
            symbol: decl.name.text,
            kind: 'function',
            language,
            file: relFile,
            line: lc.line + 1,
            exported: true,
            branchCount,
            throwCount,
            matchedTestFiles: [],
            hasNegativeTest: false,
          });
        }
      }
    }
  }

  return symbols;
}

export function extractPythonSourceSymbols(relFile: string, content: string): SourceSymbolInfo[] {
  const lines = content.split(/\r?\n/);
  const symbols: SourceSymbolInfo[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    const indent = line.search(/\S|$/);
    const match = /^(?:async\s+)?(def|class)\s+([A-Za-z][A-Za-z0-9_]*)/.exec(trimmed);
    if (match && indent === 0 && !match[2].startsWith('_')) {
      const kind = match[1] === 'class' ? 'class' : 'function';
      const name = match[2];
      let branchCount = 0;
      let throwCount = 0;
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j];
        const nextTrimmed = nextLine.trim();
        if (nextTrimmed.length > 0 && !nextTrimmed.startsWith('#') && nextLine.search(/\S|$/) === 0) {
          break;
        }
        if (/^(if|elif|for|while|except)\b/.test(nextTrimmed)) branchCount++;
        if (/^raise\b/.test(nextTrimmed)) throwCount++;
        j++;
      }
      symbols.push({
        symbol: name,
        kind,
        language: 'python',
        file: relFile,
        line: i + 1,
        exported: true,
        branchCount,
        throwCount,
        matchedTestFiles: [],
        hasNegativeTest: false,
      });
      i = j;
      continue;
    }
    i++;
  }

  return symbols;
}

export function analyzeSourceCoverage(
  rootDir: string,
  sourceFiles: string[],
  testRefsByFile: Map<string, { refs: Set<string>; hasNegativeAssertions: boolean }>
): { symbols: SourceSymbolInfo[]; findings: Finding[] } {
  const allSymbols: SourceSymbolInfo[] = [];
  const findings: Finding[] = [];

  for (const relFile of sourceFiles) {
    const base = path.posix.basename(relFile).toLowerCase();
    // Skip entrypoint CLI wrappers and barrel index files from uncovered-export noise.
    if (/^(cli|main|index)\.(ts|js|mjs|cjs|py)$/.test(base)) continue;

    let content = '';
    try {
      content = fs.readFileSync(path.join(rootDir, relFile), 'utf8');
    } catch {
      continue;
    }

    const extracted = relFile.endsWith('.py')
      ? extractPythonSourceSymbols(relFile, content)
      : extractTsSourceSymbols(relFile, content);

    for (const sym of extracted) {
      for (const [testFile, meta] of testRefsByFile.entries()) {
        if (meta.refs.has(sym.symbol)) {
          sym.matchedTestFiles.push(testFile);
          if (meta.hasNegativeAssertions) {
            sym.hasNegativeTest = true;
          }
        }
      }
      allSymbols.push(sym);

      if (sym.matchedTestFiles.length === 0 && (sym.branchCount >= 2 || sym.throwCount >= 1)) {
        findings.push({
          ruleId: 'TL-UNCOV-001',
          severity: 'medium',
          file: sym.file,
          line: sym.line,
          column: 1,
          message: `Exported ${sym.kind} "${sym.symbol}" (${sym.branchCount} branches, ${sym.throwCount} throws) is never referenced by any test`,
          evidence: `${sym.file}:${sym.line} export ${sym.kind} ${sym.symbol}`,
          fix: `Add unit tests targeting "${sym.symbol}" covering happy paths and edge cases.`,
        });
      } else if (sym.matchedTestFiles.length > 0 && sym.throwCount >= 1 && !sym.hasNegativeTest) {
        findings.push({
          ruleId: 'TL-ERRPATH-001',
          severity: 'medium',
          file: sym.file,
          line: sym.line,
          column: 1,
          message: `Exported ${sym.kind} "${sym.symbol}" contains ${sym.throwCount} throw/raise path(s), but matching test files contain no error-path assertions`,
          evidence: `Referenced in: ${sym.matchedTestFiles.join(', ')}`,
          fix: `Add a negative test verifying "${sym.symbol}" throws/rejects with the expected error on invalid input.`,
        });
      }
    }
  }

  return { symbols: allSymbols, findings };
}
