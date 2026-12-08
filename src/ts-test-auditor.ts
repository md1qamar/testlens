import ts from 'typescript';
import type { Finding, TestCaseSummary } from './types.js';

const TEST_CALLEE_NAMES = new Set(['it', 'test', 'specify', 'xit', 'xtest', 'fit']);
const SUITE_CALLEE_NAMES = new Set(['describe', 'suite', 'context', 'xdescribe', 'fdescribe']);

const SKIP_MODIFIERS = new Set(['skip', 'todo']);
const FOCUS_MODIFIERS = new Set(['only']);

const STRONG_ASSERT_METHODS = new Set([
  'strictEqual',
  'deepStrictEqual',
  'notStrictEqual',
  'equal',
  'deepEqual',
  'notEqual',
  'notDeepEqual',
  'notDeepStrictEqual',
  'match',
  'doesNotMatch',
  'throws',
  'doesNotThrow',
  'rejects',
  'doesNotReject',
  'fail',
  'ifError',
]);

const STRONG_EXPECT_MATCHERS = new Set([
  'toBe',
  'toEqual',
  'toStrictEqual',
  'toMatchObject',
  'toMatch',
  'toContain',
  'toContainEqual',
  'toHaveLength',
  'toBeGreaterThan',
  'toBeGreaterThanOrEqual',
  'toBeLessThan',
  'toBeLessThanOrEqual',
  'toBeCloseTo',
  'toHaveProperty',
  'toThrow',
  'toThrowError',
  'toSatisfy',
  'toBeInstanceOf',
  'toHaveTextContent',
  'toHaveAttribute',
  'toBeVisible',
]);

const WEAK_EXPECT_MATCHERS = new Set([
  'toBeDefined',
  'toBeUndefined',
  'toBeTruthy',
  'toBeFalsy',
  'toBeNull',
  'toBeNaN',
]);

const MOCK_EXPECT_MATCHERS = new Set([
  'toHaveBeenCalled',
  'toHaveBeenCalledTimes',
  'toHaveBeenCalledWith',
  'toHaveBeenLastCalledWith',
  'toHaveBeenNthCalledWith',
  'toHaveReturned',
  'toHaveReturnedTimes',
  'toHaveReturnedWith',
]);

const SNAPSHOT_MATCHERS = new Set([
  'toMatchSnapshot',
  'toMatchInlineSnapshot',
  'toMatchFileSnapshot',
  'toThrowErrorMatchingSnapshot',
  'toThrowErrorMatchingInlineSnapshot',
]);

const FAIL_GUARD_METHODS = new Set(['fail', 'unreachable']);

export interface TsAuditFileResult {
  testCases: TestCaseSummary[];
  findings: Finding[];
  testedSymbolsAndRefs: Set<string>;
  hasNegativeAssertions: boolean;
}

interface HelperSummary {
  assertions: number;
  strongAssertions: number;
  weakAssertions: number;
  mockAssertions: number;
  snapshotAssertions: number;
  hasNegativeAssertion: boolean;
}

interface HelperFunctionNode {
  name: string;
  body: ts.Node;
  calls: Set<string>;
  direct: HelperSummary;
}

function getLineCol(sf: ts.SourceFile, pos: number): { line: number; column: number } {
  const lc = sf.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, column: lc.character + 1 };
}

function getLineText(sf: ts.SourceFile, pos: number): string {
  const { line } = sf.getLineAndCharacterOfPosition(pos);
  const starts = sf.getLineStarts();
  const start = starts[line] ?? 0;
  const end = line + 1 < starts.length ? starts[line + 1] : sf.text.length;
  return sf.text.slice(start, end).trim();
}

function getPropertyChain(expr: ts.Expression): string[] {
  if (ts.isIdentifier(expr)) return [expr.text];
  if (ts.isPropertyAccessExpression(expr)) {
    return [...getPropertyChain(expr.expression), expr.name.text];
  }
  if (ts.isCallExpression(expr)) {
    return getPropertyChain(expr.expression);
  }
  return [];
}

function isComparisonOrPredicate(expr: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(expr)) {
    return isComparisonOrPredicate(expr.expression);
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (
      op === ts.SyntaxKind.EqualsEqualsToken ||
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === ts.SyntaxKind.LessThanToken ||
      op === ts.SyntaxKind.LessThanEqualsToken ||
      op === ts.SyntaxKind.GreaterThanToken ||
      op === ts.SyntaxKind.GreaterThanEqualsToken ||
      op === ts.SyntaxKind.InKeyword ||
      op === ts.SyntaxKind.InstanceOfKeyword ||
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.BarBarToken
    ) {
      return true;
    }
  }
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
    return isComparisonOrPredicate(expr.operand);
  }
  if (ts.isCallExpression(expr)) {
    const chain = getPropertyChain(expr.expression);
    const last = chain[chain.length - 1] || '';
    return /^(includes|startsWith|endsWith|test|match|has|every|some|is[A-Z]|has[A-Z])/.test(last);
  }
  return false;
}

function isLiteralNode(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node)) return isLiteralNode(node.expression);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    return ts.isNumericLiteral(node.operand);
  }
  return (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isNumericLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(node) && node.text === 'undefined')
  );
}

function normalizeNodeText(node: ts.Node, sf: ts.SourceFile): string {
  return node.getText(sf).replace(/\s+/g, '');
}

function detectFramework(text: string): TestCaseSummary['framework'] {
  if (/from\s+['"]vitest['"]|require\(['"]vitest['"]\)/.test(text)) return 'vitest';
  if (/from\s+['"]node:test['"]|require\(['"]node:test['"]\)/.test(text)) return 'node:test';
  if (/from\s+['"]@jest\/globals['"]|\bjest\.(fn|mock|spyOn)\b/.test(text)) return 'jest';
  if (/\bmocha\b|\bchai\b/.test(text)) return 'mocha';
  return 'generic';
}

function collectTestSubjectStem(relFile: string): string {
  const base = relFile.split('/').pop() || relFile;
  return base.replace(/\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i, '').toLowerCase();
}

function extractLiteralArgText(arg: ts.Expression, sf: ts.SourceFile): string | null {
  if (isLiteralNode(arg)) return normalizeNodeText(arg, sf);
  if (ts.isObjectLiteralExpression(arg) && arg.properties.length <= 4) {
    const allLiteral = arg.properties.every(
      (p) => ts.isPropertyAssignment(p) && isLiteralNode(p.initializer)
    );
    if (allLiteral) return normalizeNodeText(arg, sf);
  }
  return null;
}

function classifyExpectCall(
  call: ts.CallExpression,
  sf: ts.SourceFile
): {
  kind: 'strong' | 'weak' | 'mock' | 'snapshot' | 'none';
  tautologyReason?: string;
  isNegative: boolean;
  isTypeofOnly: boolean;
  expectedLiteral?: string;
} {
  if (!ts.isPropertyAccessExpression(call.expression)) {
    return { kind: 'none', isNegative: false, isTypeofOnly: false };
  }

  const matcher = call.expression.name.text;
  const fullChain = getPropertyChain(call.expression);

  let root: ts.Expression = call.expression.expression;
  let expectCall: ts.CallExpression | null = null;
  let hasNot = false;

  while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) {
    if (ts.isPropertyAccessExpression(root)) {
      if (root.name.text === 'not') hasNot = true;
      root = root.expression;
    } else {
      if (ts.isIdentifier(root.expression) && root.expression.text === 'expect') {
        expectCall = root;
        break;
      }
      root = root.expression;
    }
  }

  if (!expectCall || expectCall.arguments.length === 0) {
    return { kind: 'none', isNegative: false, isTypeofOnly: false };
  }

  const subject = expectCall.arguments[0];
  const isNegative =
    matcher === 'toThrow' ||
    matcher === 'toThrowError' ||
    fullChain.includes('rejects');

  if (SNAPSHOT_MATCHERS.has(matcher)) {
    return { kind: 'snapshot', isNegative: false, isTypeofOnly: false };
  }

  if (MOCK_EXPECT_MATCHERS.has(matcher)) {
    return { kind: 'mock', isNegative: false, isTypeofOnly: false };
  }

  if (WEAK_EXPECT_MATCHERS.has(matcher)) {
    let tautologyReason: string | undefined;
    if (isLiteralNode(subject)) {
      tautologyReason = `Assertion evaluates literal ${subject.getText(sf)} with .${matcher}()`;
    }
    return { kind: 'weak', tautologyReason, isNegative: false, isTypeofOnly: false };
  }

  if (STRONG_EXPECT_MATCHERS.has(matcher)) {
    const arg0 = call.arguments[0];
    if (hasNot && (matcher === 'toBe' || matcher === 'toEqual') && arg0) {
      const argText = arg0.getText(sf).trim();
      if (argText === 'undefined' || argText === 'null') {
        return { kind: 'weak', isNegative: false, isTypeofOnly: false };
      }
    }

    let tautologyReason: string | undefined;
    if (!hasNot && arg0 && (matcher === 'toBe' || matcher === 'toEqual' || matcher === 'toStrictEqual')) {
      const leftNorm = normalizeNodeText(subject, sf);
      const rightNorm = normalizeNodeText(arg0, sf);
      if (leftNorm === rightNorm) {
        tautologyReason = `Tautological self-assertion: expect(${subject.getText(sf)}).${matcher}(${arg0.getText(sf)})`;
      }
    }

    const unwrapped = ts.isParenthesizedExpression(subject) ? subject.expression : subject;
    const isTypeofOnly = ts.isTypeOfExpression(unwrapped);
    if (isTypeofOnly) {
      return { kind: 'weak', tautologyReason, isNegative: false, isTypeofOnly: true };
    }

    const expectedLiteral = arg0 ? extractLiteralArgText(arg0, sf) ?? undefined : undefined;
    return { kind: 'strong', tautologyReason, isNegative, isTypeofOnly: false, expectedLiteral };
  }

  // Chai-style `.to.equal(...)` / `.to.eql(...)`
  if (fullChain.includes('to') || fullChain.includes('should')) {
    if (['equal', 'eql', 'include', 'match', 'throw', 'members', 'lengthOf'].includes(matcher)) {
      return {
        kind: 'strong',
        isNegative: matcher === 'throw',
        isTypeofOnly: false,
      };
    }
    if (['exist', 'ok', 'true', 'false'].includes(matcher)) {
      return { kind: 'weak', isNegative: false, isTypeofOnly: false };
    }
  }

  return { kind: 'none', isNegative: false, isTypeofOnly: false };
}

function classifyAssertCall(
  call: ts.CallExpression,
  sf: ts.SourceFile
): {
  kind: 'strong' | 'weak' | 'mock' | 'none';
  tautologyReason?: string;
  isNegative: boolean;
  expectedLiteral?: string;
} {
  const chain = getPropertyChain(call.expression);
  if (chain.length === 0) return { kind: 'none', isNegative: false };

  const root = chain[0];
  const method = chain[chain.length - 1];

  // sinon.assert.called* or assert(fn.mock.calls.length === ...)
  if (chain.length >= 3 && root === 'sinon' && chain[1] === 'assert') {
    return { kind: 'mock', isNegative: false };
  }

  if (root !== 'assert') return { kind: 'none', isNegative: false };

  if (chain.length === 1 || method === 'ok') {
    const arg0 = call.arguments[0];
    if (!arg0) return { kind: 'weak', isNegative: false };
    if (arg0.kind === ts.SyntaxKind.TrueKeyword) {
      return {
        kind: 'weak',
        tautologyReason: `Tautological assertion: ${call.getText(sf)} always passes`,
        isNegative: false,
      };
    }
    if (isComparisonOrPredicate(arg0)) {
      return { kind: 'strong', isNegative: false };
    }
    return { kind: 'weak', isNegative: false };
  }

  if (STRONG_ASSERT_METHODS.has(method)) {
    const isNegative =
      method === 'throws' || method === 'rejects' || method === 'doesNotThrow' || method === 'doesNotReject';
    const arg0 = call.arguments[0];
    const arg1 = call.arguments[1];

    let tautologyReason: string | undefined;
    if (
      arg0 &&
      arg1 &&
      (method === 'strictEqual' || method === 'deepStrictEqual' || method === 'equal' || method === 'deepEqual')
    ) {
      if (normalizeNodeText(arg0, sf) === normalizeNodeText(arg1, sf)) {
        tautologyReason = `Tautological self-assertion: ${call.getText(sf)}`;
      }
    }

    const arg0Text = arg0 ? arg0.getText(sf) : '';
    if (
      (method === 'strictEqual' || method === 'equal') &&
      /\.mock\.calls\.length\b|\.callCount\b/.test(arg0Text)
    ) {
      return { kind: 'mock', tautologyReason, isNegative: false };
    }

    const expectedLiteral = arg1 ? extractLiteralArgText(arg1, sf) ?? undefined : undefined;
    return { kind: 'strong', tautologyReason, isNegative, expectedLiteral };
  }

  return { kind: 'none', isNegative: false };
}

function summarizeHelperDirect(body: ts.Node, sf: ts.SourceFile): { summary: HelperSummary; calls: Set<string> } {
  const summary: HelperSummary = {
    assertions: 0,
    strongAssertions: 0,
    weakAssertions: 0,
    mockAssertions: 0,
    snapshotAssertions: 0,
    hasNegativeAssertion: false,
  };
  const calls = new Set<string>();

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression)) {
        calls.add(node.expression.text);
      }
      const exp = classifyExpectCall(node, sf);
      if (exp.kind !== 'none') {
        summary.assertions++;
        if (exp.kind === 'strong') summary.strongAssertions++;
        else if (exp.kind === 'weak') summary.weakAssertions++;
        else if (exp.kind === 'mock') summary.mockAssertions++;
        else if (exp.kind === 'snapshot') summary.snapshotAssertions++;
        if (exp.isNegative) summary.hasNegativeAssertion = true;
      } else {
        const asrt = classifyAssertCall(node, sf);
        if (asrt.kind !== 'none') {
          summary.assertions++;
          if (asrt.kind === 'strong') summary.strongAssertions++;
          else if (asrt.kind === 'weak') summary.weakAssertions++;
          else if (asrt.kind === 'mock') summary.mockAssertions++;
          if (asrt.isNegative) summary.hasNegativeAssertion = true;
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(body);

  return { summary, calls };
}

function resolveHelpers(sf: ts.SourceFile): Map<string, HelperSummary> {
  const rawHelpers = new Map<string, HelperFunctionNode>();

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      const { summary, calls } = summarizeHelperDirect(stmt.body, sf);
      rawHelpers.set(stmt.name.text, { name: stmt.name.text, body: stmt.body, calls, direct: summary });
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          const { summary, calls } = summarizeHelperDirect(decl.initializer.body, sf);
          rawHelpers.set(decl.name.text, {
            name: decl.name.text,
            body: decl.initializer.body,
            calls,
            direct: summary,
          });
        }
      }
    }
  }

  const resolved = new Map<string, HelperSummary>();
  function resolve(name: string, visiting: Set<string>): HelperSummary {
    const cached = resolved.get(name);
    if (cached) return cached;
    const node = rawHelpers.get(name);
    if (!node || visiting.has(name)) {
      return {
        assertions: 0,
        strongAssertions: 0,
        weakAssertions: 0,
        mockAssertions: 0,
        snapshotAssertions: 0,
        hasNegativeAssertion: false,
      };
    }

    visiting.add(name);
    const total: HelperSummary = { ...node.direct };
    for (const callee of node.calls) {
      if (rawHelpers.has(callee)) {
        const sub = resolve(callee, visiting);
        total.assertions += sub.assertions;
        total.strongAssertions += sub.strongAssertions;
        total.weakAssertions += sub.weakAssertions;
        total.mockAssertions += sub.mockAssertions;
        total.snapshotAssertions += sub.snapshotAssertions;
        total.hasNegativeAssertion = total.hasNegativeAssertion || sub.hasNegativeAssertion;
      }
    }
    visiting.delete(name);
    resolved.set(name, total);
    return total;
  }

  for (const name of rawHelpers.keys()) {
    resolve(name, new Set());
  }

  return resolved;
}

function isFailGuardCall(node: ts.CallExpression): boolean {
  const chain = getPropertyChain(node.expression);
  if (chain.length === 0) return false;
  const last = chain[chain.length - 1];
  if (FAIL_GUARD_METHODS.has(last)) return true;
  if (chain[0] === 'assert' && node.arguments[0]?.kind === ts.SyntaxKind.FalseKeyword) return true;
  if (last === 'toBe' && node.arguments[0]?.kind === ts.SyntaxKind.FalseKeyword) return true;
  return false;
}

function containsFailGuard(node: ts.Node): boolean {
  let found = false;
  function visit(n: ts.Node): void {
    if (found) return;
    if (ts.isThrowStatement(n)) {
      found = true;
      return;
    }
    if (ts.isCallExpression(n) && isFailGuardCall(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  }
  visit(node);
  return found;
}

function catchBlockRethrows(catchBlock: ts.Block): boolean {
  if (catchBlock.statements.length === 0) return false;
  const last = catchBlock.statements[catchBlock.statements.length - 1];
  return ts.isThrowStatement(last);
}

function isAwaitedOrReturnedOrStored(node: ts.Node, bodyRoot: ts.Node): {
  handled: boolean;
  storedVarName?: string;
} {
  let curr: ts.Node | undefined = node.parent;
  while (curr && curr !== bodyRoot) {
    if (ts.isAwaitExpression(curr) || ts.isReturnStatement(curr) || ts.isArrowFunction(curr)) {
      return { handled: true };
    }
    if (ts.isCallExpression(curr) && ts.isPropertyAccessExpression(curr.expression)) {
      const prop = curr.expression.name.text;
      if (prop === 'then' || prop === 'catch' || prop === 'finally' || prop === 'all' || prop === 'allSettled') {
        curr = curr.parent;
        continue;
      }
    }
    if (ts.isVariableDeclaration(curr) && ts.isIdentifier(curr.name)) {
      return { handled: false, storedVarName: curr.name.text };
    }
    if (ts.isExpressionStatement(curr)) {
      return { handled: false };
    }
    curr = curr.parent;
  }
  return { handled: false };
}

function isVariableAwaitedLater(varName: string, bodyRoot: ts.Node): boolean {
  let awaited = false;
  function visit(n: ts.Node): void {
    if (awaited) return;
    if (ts.isAwaitExpression(n) || ts.isReturnStatement(n)) {
      const inner = n.expression;
      if (inner && ts.isIdentifier(inner) && inner.text === varName) {
        awaited = true;
        return;
      }
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const name = n.expression.name.text;
      if ((name === 'all' || name === 'allSettled') && n.arguments.some((a) => a.getText().includes(varName))) {
        awaited = true;
        return;
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(bodyRoot);
  return awaited;
}

function extractTestInvocation(
  call: ts.CallExpression,
  sf: ts.SourceFile
): {
  kind: 'test' | 'suite';
  name: string;
  body: ts.ArrowFunction | ts.FunctionExpression;
  isSkipped: boolean;
  isFocused: boolean;
} | null {
  const chain = getPropertyChain(call.expression);
  if (chain.length === 0) return null;

  const root = chain[0];
  const isTest = TEST_CALLEE_NAMES.has(root);
  const isSuite = SUITE_CALLEE_NAMES.has(root);
  if (!isTest && !isSuite) return null;

  let isSkipped = root === 'xit' || root === 'xtest' || root === 'xdescribe';
  let isFocused = root === 'fit' || root === 'fdescribe';

  for (const mod of chain.slice(1)) {
    if (SKIP_MODIFIERS.has(mod)) isSkipped = true;
    if (FOCUS_MODIFIERS.has(mod)) isFocused = true;
  }

  let fnArg: ts.ArrowFunction | ts.FunctionExpression | null = null;
  for (let i = call.arguments.length - 1; i >= 0; i--) {
    const arg = call.arguments[i];
    if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
      fnArg = arg;
      break;
    }
    if (ts.isObjectLiteralExpression(arg)) {
      for (const prop of arg.properties) {
        if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
          if (prop.name.text === 'skip' && prop.initializer.kind === ts.SyntaxKind.TrueKeyword) {
            isSkipped = true;
          }
          if (prop.name.text === 'only' && prop.initializer.kind === ts.SyntaxKind.TrueKeyword) {
            isFocused = true;
          }
        }
      }
    }
  }

  if (!fnArg) {
    if (isTest && chain.includes('todo')) {
      const nameArg = call.arguments[0];
      const name =
        nameArg && (ts.isStringLiteral(nameArg) || ts.isNoSubstitutionTemplateLiteral(nameArg))
          ? nameArg.text
          : '<todo test>';
      return {
        kind: 'test',
        name,
        body: ts.factory.createArrowFunction(
          undefined,
          undefined,
          [],
          undefined,
          undefined,
          ts.factory.createBlock([])
        ),
        isSkipped: true,
        isFocused: false,
      };
    }
    return null;
  }

  const nameArg = call.arguments[0];
  const name =
    nameArg && (ts.isStringLiteral(nameArg) || ts.isNoSubstitutionTemplateLiteral(nameArg))
      ? nameArg.text
      : nameArg
        ? nameArg.getText(sf).slice(0, 80)
        : '<anonymous>';

  return { kind: isTest ? 'test' : 'suite', name, body: fnArg, isSkipped, isFocused };
}

export function auditTypeScriptTestFile(relFile: string, content: string): TsAuditFileResult {
  const scriptKind =
    relFile.endsWith('.tsx')
      ? ts.ScriptKind.TSX
      : relFile.endsWith('.jsx')
        ? ts.ScriptKind.JSX
        : /\.(js|mjs|cjs)$/i.test(relFile)
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(relFile, content, ts.ScriptTarget.Latest, true, scriptKind);
  const framework = detectFramework(content);
  const language: TestCaseSummary['language'] = /\.(js|mjs|cjs|jsx)$/i.test(relFile)
    ? 'javascript'
    : 'typescript';

  const findings: Finding[] = [];
  const testCases: TestCaseSummary[] = [];
  const testedSymbolsAndRefs = new Set<string>();
  let hasNegativeAssertions = false;

  const helpers = resolveHelpers(sf);
  const subjectStem = collectTestSubjectStem(relFile);
  const fileUsesFakeTimers = /\b(useFakeTimers|mock\.timers)\b/.test(content);

  // Check file-level self-mocking (e.g., foo.test.ts mocking ./foo)
  function scanFileLevelImportsAndMocks(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause?.name) testedSymbolsAndRefs.add(clause.name.text);
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          testedSymbolsAndRefs.add(el.propertyName ? el.propertyName.text : el.name.text);
        }
      }
    }
    if (ts.isCallExpression(node)) {
      const chain = getPropertyChain(node.expression);
      const isMockModule =
        (chain[0] === 'vi' || chain[0] === 'jest' || chain[0] === 'mock') &&
        (chain[1] === 'mock' || chain[1] === 'module' || chain[1] === 'doMock');
      if (isMockModule && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
        const mockedPath = node.arguments[0].text.toLowerCase();
        const mockedStem = (mockedPath.split('/').pop() || '').replace(/\.(ts|js|mjs|cjs)$/, '');
        if (subjectStem && mockedStem && mockedStem === subjectStem) {
          const { line, column } = getLineCol(sf, node.getStart(sf));
          findings.push({
            ruleId: 'TL-MOCK-001',
            severity: 'high',
            file: relFile,
            line,
            column,
            message: `Test file mocks its own unit under test ("${node.arguments[0].text}")`,
            evidence: getLineText(sf, node.getStart(sf)),
            fix: 'Mock external I/O boundaries rather than the module under test itself.',
          });
        }
      }
    }
    ts.forEachChild(node, scanFileLevelImportsAndMocks);
  }
  scanFileLevelImportsAndMocks(sf);

  function walkSuitesAndTests(
    node: ts.Node,
    suiteStack: string[],
    inheritedSkip: boolean,
    inheritedFocus: boolean
  ): void {
    if (ts.isCallExpression(node)) {
      const extracted = extractTestInvocation(node, sf);
      if (extracted) {
        const { kind, name, body, isSkipped, isFocused } = extracted;
        const effectiveSkip = inheritedSkip || isSkipped;
        const effectiveFocus = inheritedFocus || isFocused;
        const startPos = node.getStart(sf);
        const startLC = getLineCol(sf, startPos);
        const endLC = getLineCol(sf, node.getEnd());

        if (kind === 'suite') {
          if (isSkipped || isFocused) {
            findings.push({
              ruleId: 'TL-SKIP-001',
              severity: 'high',
              file: relFile,
              line: startLC.line,
              column: startLC.column,
              endLine: endLC.line,
              testName: name,
              message: isFocused
                ? `Focused test suite "${name}" disables the rest of the test file`
                : `Skipped test suite "${name}" hides unverified behavior`,
              evidence: getLineText(sf, startPos),
              fix: `Remove .${isFocused ? 'only' : 'skip'} from suite "${name}" so all tests execute in CI.`,
            });
          }
          walkSuitesAndTests(body.body, [...suiteStack, name], effectiveSkip, effectiveFocus);
          return;
        }

        // It is an individual test case!
        const suiteName = suiteStack.length > 0 ? suiteStack.join(' > ') : undefined;
        const isAsync = Boolean(body.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));

        let testFindings = 0;
        if (isSkipped || isFocused) {
          testFindings++;
          findings.push({
            ruleId: 'TL-SKIP-001',
            severity: 'high',
            file: relFile,
            line: startLC.line,
            column: startLC.column,
            endLine: endLC.line,
            testName: name,
            message: isFocused
              ? `Focused test "${name}" (.only) silently excludes sibling tests`
              : `Skipped test "${name}" (.skip/.todo) provides zero runtime verification`,
            evidence: getLineText(sf, startPos),
            fix: `Remove ${isFocused ? '.only' : '.skip'} and verify the test passes reliably.`,
          });
        }

        let strongAssertions = 0;
        let weakAssertions = 0;
        let mockAssertions = 0;
        let snapshotAssertions = 0;
        let mockSetupCount = 0;
        const stubbedReturnLiterals = new Set<string>();
        const assertedLiterals = new Set<string>();
        const unawaitedAsyncFindings = new Set<number>();

        function inspectTestBody(inner: ts.Node): void {
          if (ts.isIdentifier(inner)) {
            testedSymbolsAndRefs.add(inner.text);
          }

          // Skip nested function declarations inside a test unless they are immediate callbacks
          if (ts.isTryStatement(inner) && inner.catchClause) {
            const tryBlock = inner.tryBlock;
            const catchBlock = inner.catchClause.block;
            if (!catchBlockRethrows(catchBlock) && !containsFailGuard(tryBlock)) {
              const lc = getLineCol(sf, inner.getStart(sf));
              testFindings++;
              findings.push({
                ruleId: 'TL-CATCH-001',
                severity: 'critical',
                file: relFile,
                line: lc.line,
                column: lc.column,
                endLine: getLineCol(sf, inner.getEnd()).line,
                testName: name,
                message: `try/catch error test "${name}" lacks a fail guard in the try block — if the tested call stops throwing, this test silently passes`,
                evidence: getLineText(sf, inner.getStart(sf)),
                fix: 'Replace try/catch with `assert.throws(...)`, `await assert.rejects(...)`, or `await expect(...).rejects.toThrow(...)`, or add `assert.fail(...)` at the end of the try block.',
              });
            }
          }

          if (ts.isCallExpression(inner)) {
            const chain = getPropertyChain(inner.expression);
            const last = chain[chain.length - 1] || '';

            // Collect mock setup & literal return stubs
            if (
              ['mockReturnValue', 'mockReturnValueOnce', 'mockResolvedValue', 'mockResolvedValueOnce'].includes(last)
            ) {
              mockSetupCount++;
              if (inner.arguments[0]) {
                const lit = extractLiteralArgText(inner.arguments[0], sf);
                if (lit) stubbedReturnLiterals.add(lit);
              }
            } else if (
              ((chain[0] === 'vi' || chain[0] === 'jest' || chain[0] === 'mock' || chain[0] === 'sinon') &&
                ['fn', 'spyOn', 'method', 'stub', 'mock'].includes(last)) ||
              last === 'mockImplementation'
            ) {
              mockSetupCount++;
            }

            // Detect unawaited async assertions
            const isAsyncAssertion =
              (chain[0] === 'assert' && (last === 'rejects' || last === 'doesNotReject')) ||
              ((chain.includes('rejects') || chain.includes('resolves')) && chain[0] === 'expect');

            if (isAsyncAssertion) {
              hasNegativeAssertions = hasNegativeAssertions || chain.includes('rejects');
              const handled = isAwaitedOrReturnedOrStored(inner, body.body);
              const isActuallyHandled =
                handled.handled || (handled.storedVarName ? isVariableAwaitedLater(handled.storedVarName, body.body) : false);
              if (!isActuallyHandled) {
                const lc = getLineCol(sf, inner.getStart(sf));
                if (!unawaitedAsyncFindings.has(lc.line)) {
                  unawaitedAsyncFindings.add(lc.line);
                  testFindings++;
                  findings.push({
                    ruleId: 'TL-ASYNC-001',
                    severity: 'critical',
                    file: relFile,
                    line: lc.line,
                    column: lc.column,
                    testName: name,
                    message: `Async assertion in "${name}" is neither awaited nor returned — promise failures can pass silently`,
                    evidence: getLineText(sf, inner.getStart(sf)),
                    fix: 'Prefix the assertion with `await` (inside an `async` test) or `return` the promise.',
                  });
                }
              }
            }

            // Classify assertions
            const exp = classifyExpectCall(inner, sf);
            if (exp.kind !== 'none') {
              if (exp.isNegative) hasNegativeAssertions = true;
              if (exp.expectedLiteral) assertedLiterals.add(exp.expectedLiteral);
              if (exp.kind === 'strong') strongAssertions++;
              else if (exp.kind === 'weak') weakAssertions++;
              else if (exp.kind === 'mock') mockAssertions++;
              else if (exp.kind === 'snapshot') snapshotAssertions++;

              if (exp.tautologyReason) {
                const lc = getLineCol(sf, inner.getStart(sf));
                testFindings++;
                findings.push({
                  ruleId: 'TL-TAUT-001',
                  severity: 'high',
                  file: relFile,
                  line: lc.line,
                  column: lc.column,
                  testName: name,
                  message: exp.tautologyReason,
                  evidence: getLineText(sf, inner.getStart(sf)),
                  fix: 'Assert against an independent expected value computed from the specification, not a self-reference or literal tautology.',
                });
              }
            } else {
              const asrt = classifyAssertCall(inner, sf);
              if (asrt.kind !== 'none') {
                if (asrt.isNegative) hasNegativeAssertions = true;
                if (asrt.expectedLiteral) assertedLiterals.add(asrt.expectedLiteral);
                if (asrt.kind === 'strong') strongAssertions++;
                else if (asrt.kind === 'weak') weakAssertions++;
                else if (asrt.kind === 'mock') mockAssertions++;

                if (asrt.tautologyReason) {
                  const lc = getLineCol(sf, inner.getStart(sf));
                  testFindings++;
                  findings.push({
                    ruleId: 'TL-TAUT-001',
                    severity: 'high',
                    file: relFile,
                    line: lc.line,
                    column: lc.column,
                    testName: name,
                    message: asrt.tautologyReason,
                    evidence: getLineText(sf, inner.getStart(sf)),
                    fix: 'Assert real computed output against a concrete independent expectation.',
                  });
                }
              } else if (ts.isIdentifier(inner.expression)) {
                // Delegate assertions to local helper functions if present
                const helper = helpers.get(inner.expression.text);
                if (helper) {
                  strongAssertions += helper.strongAssertions;
                  weakAssertions += helper.weakAssertions;
                  mockAssertions += helper.mockAssertions;
                  snapshotAssertions += helper.snapshotAssertions;
                  if (helper.hasNegativeAssertion) hasNegativeAssertions = true;
                }
              }
            }

            // Flakiness hazards: unseeded Math.random(), live network fetch, hardcoded ports, sleeps
            if (chain[0] === 'Math' && chain[1] === 'random') {
              const lc = getLineCol(sf, inner.getStart(sf));
              testFindings++;
              findings.push({
                ruleId: 'TL-FLAKY-001',
                severity: 'medium',
                file: relFile,
                line: lc.line,
                column: lc.column,
                testName: name,
                message: `Unseeded Math.random() in test "${name}" introduces non-deterministic test runs`,
                evidence: getLineText(sf, inner.getStart(sf)),
                fix: 'Replace Math.random() with a deterministic seeded PRNG or fixed fixture inputs.',
              });
            }

            if (last === 'listen' && inner.arguments[0] && ts.isNumericLiteral(inner.arguments[0])) {
              const port = Number(inner.arguments[0].text);
              if (port > 0) {
                const lc = getLineCol(sf, inner.getStart(sf));
                testFindings++;
                findings.push({
                  ruleId: 'TL-FLAKY-001',
                  severity: 'medium',
                  file: relFile,
                  line: lc.line,
                  column: lc.column,
                  testName: name,
                  message: `Hardcoded port ${port} in .listen(${port}) causes EADDRINUSE flakes in parallel runs`,
                  evidence: getLineText(sf, inner.getStart(sf)),
                  fix: 'Use ephemeral port .listen(0) and read server.address().port.',
                });
              }
            }

            if (
              (chain[0] === 'fetch' || (chain[0] === 'axios' && ['get', 'post', 'request'].includes(last))) &&
              inner.arguments[0] &&
              ts.isStringLiteral(inner.arguments[0])
            ) {
              const url = inner.arguments[0].text;
              if (/^https?:\/\//i.test(url) && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(url)) {
                const lc = getLineCol(sf, inner.getStart(sf));
                testFindings++;
                findings.push({
                  ruleId: 'TL-FLAKY-001',
                  severity: 'medium',
                  file: relFile,
                  line: lc.line,
                  column: lc.column,
                  testName: name,
                  message: `Live external network call (${url}) makes unit test "${name}" network-dependent and flaky`,
                  evidence: getLineText(sf, inner.getStart(sf)),
                  fix: 'Spin up an ephemeral local node:http server on port 0 or stub the transport boundary.',
                });
              }
            }

            if (
              chain[0] === 'setTimeout' &&
              !fileUsesFakeTimers &&
              inner.arguments[1] &&
              ts.isNumericLiteral(inner.arguments[1]) &&
              Number(inner.arguments[1].text) >= 100
            ) {
              const lc = getLineCol(sf, inner.getStart(sf));
              testFindings++;
              findings.push({
                ruleId: 'TL-FLAKY-001',
                severity: 'medium',
                file: relFile,
                line: lc.line,
                column: lc.column,
                testName: name,
                message: `Wall-clock setTimeout(${inner.arguments[1].text}ms) sleep synchronization causes slow/flaky tests`,
                evidence: getLineText(sf, inner.getStart(sf)),
                fix: 'Use deterministic fake timers or await explicit event/promise signals instead of arbitrary delays.',
              });
            }
          }

          ts.forEachChild(inner, inspectTestBody);
        }

        inspectTestBody(body.body);

        const assertionCount = strongAssertions + weakAssertions + mockAssertions + snapshotAssertions;

        if (!effectiveSkip && assertionCount === 0) {
          testFindings++;
          findings.push({
            ruleId: 'TL-NOASSERT-001',
            severity: 'critical',
            file: relFile,
            line: startLC.line,
            column: startLC.column,
            endLine: endLC.line,
            testName: name,
            message: `Test "${name}" has 0 assertions — executes code without verifying any outcome`,
            evidence: getLineText(sf, startPos),
            fix: 'Add explicit behavioral assertions verifying return values, state transitions, or thrown errors.',
          });
        } else if (!effectiveSkip && strongAssertions === 0 && weakAssertions > 0 && mockAssertions === 0) {
          testFindings++;
          findings.push({
            ruleId: 'TL-WEAK-001',
            severity: 'medium',
            file: relFile,
            line: startLC.line,
            column: startLC.column,
            endLine: endLC.line,
            testName: name,
            message: `Test "${name}" relies solely on ${weakAssertions} weak existence/truthiness assertion(s) without checking exact output`,
            evidence: getLineText(sf, startPos),
            fix: 'Upgrade weak checks (toBeDefined/toBeTruthy/assert.ok) to exact structural or value assertions.',
          });
        } else if (!effectiveSkip && strongAssertions === 0 && snapshotAssertions > 0) {
          testFindings++;
          findings.push({
            ruleId: 'TL-SNAP-001',
            severity: 'low',
            file: relFile,
            line: startLC.line,
            column: startLC.column,
            endLine: endLC.line,
            testName: name,
            message: `Test "${name}" relies exclusively on snapshot assertions without explicit semantic invariants`,
            evidence: getLineText(sf, startPos),
            fix: 'Pair snapshot checks with explicit assertions on critical output fields so regressions fail visibly.',
          });
        }

        // Mock theater checks
        if (!effectiveSkip && mockAssertions > 0 && strongAssertions === 0) {
          testFindings++;
          findings.push({
            ruleId: 'TL-MOCK-001',
            severity: 'high',
            file: relFile,
            line: startLC.line,
            column: startLC.column,
            endLine: endLC.line,
            testName: name,
            message: `Test "${name}" only asserts mock call counts/arguments (${mockAssertions}) with 0 state or output assertions`,
            evidence: getLineText(sf, startPos),
            fix: 'Assert observable state changes or returned outputs in addition to mock interaction checks.',
          });
        } else if (
          !effectiveSkip &&
          mockSetupCount > 0 &&
          stubbedReturnLiterals.size > 0 &&
          strongAssertions > 0 &&
          strongAssertions <= 2
        ) {
          const mirrorHits = [...stubbedReturnLiterals].filter((lit) => assertedLiterals.has(lit));
          if (mirrorHits.length > 0) {
            testFindings++;
            findings.push({
              ruleId: 'TL-MOCK-001',
              severity: 'high',
              file: relFile,
              line: startLC.line,
              column: startLC.column,
              endLine: endLC.line,
              testName: name,
              message: `Mirror-mock theater in "${name}": mock returns literal ${mirrorHits[0]} and test only asserts that exact stubbed value`,
              evidence: getLineText(sf, startPos),
              fix: 'Verify real logic or transformations performed on the mocked dependency rather than echoing the stub literal.',
            });
          }
        }

        const loc = Math.max(1, endLC.line - startLC.line + 1);
        const oracleDensity = Number(((strongAssertions * 10) / loc).toFixed(2));

        testCases.push({
          name,
          suite: suiteName,
          file: relFile,
          line: startLC.line,
          endLine: endLC.line,
          framework,
          language,
          isAsync,
          isSkipped: effectiveSkip,
          isFocused: effectiveFocus,
          assertionCount,
          strongAssertions,
          weakAssertions,
          mockAssertions,
          mockSetupCount,
          snapshotAssertions,
          oracleDensity,
          findingsCount: testFindings,
        });

        return;
      }
    }

    ts.forEachChild(node, (child) => walkSuitesAndTests(child, suiteStack, inheritedSkip, inheritedFocus));
  }

  walkSuitesAndTests(sf, [], false, false);

  return {
    testCases,
    findings,
    testedSymbolsAndRefs,
    hasNegativeAssertions,
  };
}
