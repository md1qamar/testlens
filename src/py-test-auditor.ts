import type { Finding, TestCaseSummary } from './types.js';

export interface PyAuditFileResult {
  testCases: TestCaseSummary[];
  findings: Finding[];
  testedSymbolsAndRefs: Set<string>;
  hasNegativeAssertions: boolean;
}

interface PyTestBlock {
  name: string;
  suite?: string;
  startLine: number;
  endLine: number;
  isAsync: boolean;
  isSkipped: boolean;
  lines: Array<{ lineNo: number; code: string; raw: string }>;
}

/**
 * Strips Python string literals and # comments safely while tracking multiline triple-quoted strings.
 */
function stripPythonCommentsAndStrings(lines: string[]): string[] {
  const out: string[] = [];
  let inTriple: '"""' | "'''" | null = null;

  for (const raw of lines) {
    let i = 0;
    let cleaned = '';
    while (i < raw.length) {
      if (inTriple) {
        if (raw.startsWith(inTriple, i)) {
          cleaned += inTriple;
          inTriple = null;
          i += 3;
        } else {
          cleaned += ' ';
          i++;
        }
        continue;
      }

      const ch = raw[i];
      if (ch === '#') {
        break;
      }
      if (raw.startsWith('"""', i) || raw.startsWith("'''", i)) {
        const delim = raw.slice(i, i + 3) as '"""' | "'''";
        cleaned += delim;
        inTriple = delim;
        i += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        cleaned += quote;
        i++;
        while (i < raw.length) {
          if (raw[i] === '\\' && i + 1 < raw.length) {
            cleaned += '  ';
            i += 2;
            continue;
          }
          if (raw[i] === quote) {
            cleaned += quote;
            i++;
            break;
          }
          cleaned += ' ';
          i++;
        }
        continue;
      }
      cleaned += ch;
      i++;
    }
    out.push(cleaned);
  }
  return out;
}

function splitPythonLogicalLines(rawLines: string[], cleanedLines: string[]): PyTestBlock[] {
  const blocks: PyTestBlock[] = [];
  let currentClass: { name: string; indent: number } | null = null;
  let pendingDecorators: string[] = [];

  let i = 0;
  while (i < rawLines.length) {
    const raw = rawLines[i];
    const clean = cleanedLines[i];
    const trimmed = clean.trim();
    const indent = raw.search(/\S|$/);

    if (!trimmed) {
      i++;
      continue;
    }

    if (currentClass && indent <= currentClass.indent && !trimmed.startsWith('@')) {
      currentClass = null;
    }

    if (trimmed.startsWith('@')) {
      pendingDecorators.push(trimmed);
      i++;
      continue;
    }

    const classMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
    if (classMatch) {
      currentClass = { name: classMatch[1], indent };
      pendingDecorators = [];
      i++;
      continue;
    }

    const defMatch = /^(?:(async)\s+)?def\s+(test_[A-Za-z0-9_]*)\s*\(/.exec(trimmed);
    if (defMatch) {
      const isAsync = Boolean(defMatch[1]);
      const name = defMatch[2];
      const suite = currentClass && indent > currentClass.indent ? currentClass.name : undefined;
      const isSkipped = pendingDecorators.some((d) => /pytest\.mark\.skip|unittest\.skip/.test(d));
      pendingDecorators = [];

      const startLine = i + 1;
      const bodyLines: PyTestBlock['lines'] = [];
      let j = i + 1;
      while (j < rawLines.length) {
        const nextRaw = rawLines[j];
        const nextClean = cleanedLines[j];
        const nextTrimmed = nextClean.trim();
        if (nextTrimmed.length === 0) {
          j++;
          continue;
        }
        const nextIndent = nextRaw.search(/\S|$/);
        if (nextIndent <= indent) break;
        bodyLines.push({ lineNo: j + 1, code: nextTrimmed, raw: nextRaw });
        j++;
      }

      blocks.push({
        name,
        suite,
        startLine,
        endLine: Math.max(startLine, j),
        isAsync,
        isSkipped,
        lines: bodyLines,
      });
      i = j;
      continue;
    }

    pendingDecorators = [];
    i++;
  }

  return blocks;
}

export function auditPythonTestFile(relFile: string, content: string): PyAuditFileResult {
  const rawLines = content.split(/\r?\n/);
  const cleanedLines = stripPythonCommentsAndStrings(rawLines);
  const blocks = splitPythonLogicalLines(rawLines, cleanedLines);
  const framework: TestCaseSummary['framework'] = /unittest\.TestCase|self\.assert/.test(content)
    ? 'unittest'
    : 'pytest';

  const findings: Finding[] = [];
  const testCases: TestCaseSummary[] = [];
  const testedSymbolsAndRefs = new Set<string>();
  let hasNegativeAssertions = false;

  // Collect referenced identifiers from imports & code
  for (const clean of cleanedLines) {
    for (const match of clean.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      testedSymbolsAndRefs.add(match[1]);
    }
  }

  for (const block of blocks) {
    let strongAssertions = 0;
    let weakAssertions = 0;
    let mockAssertions = 0;
    let mockSetupCount = 0;
    let blockFindings = 0;
    let blockSkipped = block.isSkipped;

    if (block.isSkipped) {
      blockFindings++;
      findings.push({
        ruleId: 'TL-SKIP-001',
        severity: 'high',
        file: relFile,
        line: block.startLine,
        column: 1,
        endLine: block.endLine,
        testName: block.name,
        message: `Skipped Python test "${block.name}" provides zero runtime verification`,
        evidence: rawLines[block.startLine - 1]?.trim() || block.name,
        fix: 'Remove @pytest.mark.skip / @unittest.skip so this test executes in CI.',
      });
    }

    for (let idx = 0; idx < block.lines.length; idx++) {
      const { lineNo, code, raw } = block.lines[idx];

      if (/^(pytest\.skip|self\.skipTest)\(/.test(code)) {
        blockSkipped = true;
        blockFindings++;
        findings.push({
          ruleId: 'TL-SKIP-001',
          severity: 'high',
          file: relFile,
          line: lineNo,
          column: 1,
          testName: block.name,
          message: `Runtime skip in "${block.name}" bypasses test execution`,
          evidence: raw.trim(),
          fix: 'Remove unconditional skip calls or replace with deterministic test fixtures.',
        });
      }

      if (/(?:MagicMock|Mock|monkeypatch\.setattr|mocker\.patch|patch\()/.test(code)) {
        mockSetupCount++;
      }

      if (/\.assert_(?:called|called_once|called_with|called_once_with|any_call|has_calls|not_called)\b/.test(code)) {
        mockAssertions++;
      } else if (/pytest\.raises\b|self\.assertRaises\b/.test(code)) {
        strongAssertions++;
        hasNegativeAssertions = true;
      } else if (/^self\.assert(True|False|IsNotNone|IsNone)\b/.test(code)) {
        const inner = code.replace(/^self\.assert\w+\(/, '').replace(/\)$/, '').trim();
        if (inner === 'True' || inner === 'False') {
          blockFindings++;
          findings.push({
            ruleId: 'TL-TAUT-001',
            severity: 'high',
            file: relFile,
            line: lineNo,
            column: 1,
            testName: block.name,
            message: `Tautological assertion: ${raw.trim()}`,
            evidence: raw.trim(),
            fix: 'Assert computed output against an expected specification value.',
          });
        }
        weakAssertions++;
      } else if (/^self\.assert[A-Z]/.test(code)) {
        strongAssertions++;
      } else if (/^assert\s+/.test(code)) {
        const expr = code.slice('assert'.length).trim().split(',')[0].trim();
        if (expr === 'True') {
          blockFindings++;
          findings.push({
            ruleId: 'TL-TAUT-001',
            severity: 'high',
            file: relFile,
            line: lineNo,
            column: 1,
            testName: block.name,
            message: `Tautological assertion: ${raw.trim()} always passes`,
            evidence: raw.trim(),
            fix: 'Replace `assert True` with an assertion over actual program output.',
          });
          weakAssertions++;
        } else {
          const eqMatch = /^([A-Za-z_][A-Za-z0-9_.]*)\s*==\s*([A-Za-z_][A-Za-z0-9_.]*)$/.exec(expr);
          if (eqMatch && eqMatch[1] === eqMatch[2]) {
            blockFindings++;
            findings.push({
              ruleId: 'TL-TAUT-001',
              severity: 'high',
              file: relFile,
              line: lineNo,
              column: 1,
              testName: block.name,
              message: `Tautological self-comparison: ${raw.trim()}`,
              evidence: raw.trim(),
              fix: 'Compare actual result against an independent expected value.',
            });
          }
          if (/^[A-Za-z_][A-Za-z0-9_.]*(\s+is\s+not\s+None)?$/.test(expr) || /^bool\(/.test(expr)) {
            weakAssertions++;
          } else {
            strongAssertions++;
          }
        }
      }

      // Check try: ... except ... without pytest.fail / self.fail / assert False
      if (/^try\s*:/.test(code)) {
        const tryIndent = raw.search(/\S|$/);
        let hasFailInTry = false;
        let hasExcept = false;
        for (let k = idx + 1; k < block.lines.length; k++) {
          const innerIndent = block.lines[k].raw.search(/\S|$/);
          const innerCode = block.lines[k].code;
          if (innerIndent <= tryIndent) {
            if (/^except\b/.test(innerCode)) {
              hasExcept = true;
            }
            break;
          }
          if (/(pytest\.fail|self\.fail|assert\s+False|raise\s+AssertionError)/.test(innerCode)) {
            hasFailInTry = true;
          }
        }
        if (hasExcept && !hasFailInTry) {
          blockFindings++;
          findings.push({
            ruleId: 'TL-CATCH-001',
            severity: 'critical',
            file: relFile,
            line: lineNo,
            column: 1,
            testName: block.name,
            message: `try/except test "${block.name}" has no fail guard inside try — silently passes if no exception is raised`,
            evidence: raw.trim(),
            fix: 'Use `with pytest.raises(...)` or `with self.assertRaises(...)` instead of manual try/except.',
          });
        }
      }

      // Flakiness hazards
      if (/\b(time\.sleep|random\.random|random\.randint)\s*\(/.test(code)) {
        blockFindings++;
        findings.push({
          ruleId: 'TL-FLAKY-001',
          severity: 'medium',
          file: relFile,
          line: lineNo,
          column: 1,
          testName: block.name,
          message: `Non-deterministic call in "${block.name}": ${raw.trim()}`,
          evidence: raw.trim(),
          fix: 'Seed randomness explicitly (`random.Random(seed)`) or mock clocks/sleeps.',
        });
      }
    }

    const assertionCount = strongAssertions + weakAssertions + mockAssertions;
    if (!blockSkipped && assertionCount === 0) {
      blockFindings++;
      findings.push({
        ruleId: 'TL-NOASSERT-001',
        severity: 'critical',
        file: relFile,
        line: block.startLine,
        column: 1,
        endLine: block.endLine,
        testName: block.name,
        message: `Test "${block.name}" has 0 assertions`,
        evidence: rawLines[block.startLine - 1]?.trim() || block.name,
        fix: 'Add `assert` or `pytest.raises` checks verifying observable behavior.',
      });
    } else if (!blockSkipped && strongAssertions === 0 && weakAssertions > 0 && mockAssertions === 0) {
      blockFindings++;
      findings.push({
        ruleId: 'TL-WEAK-001',
        severity: 'medium',
        file: relFile,
        line: block.startLine,
        column: 1,
        endLine: block.endLine,
        testName: block.name,
        message: `Test "${block.name}" uses only weak existence/truthiness assertions`,
        evidence: rawLines[block.startLine - 1]?.trim() || block.name,
        fix: 'Assert exact return values or properties instead of `is not None` / `bool(...)`.',
      });
    }

    if (!blockSkipped && mockAssertions > 0 && strongAssertions === 0) {
      blockFindings++;
      findings.push({
        ruleId: 'TL-MOCK-001',
        severity: 'high',
        file: relFile,
        line: block.startLine,
        column: 1,
        endLine: block.endLine,
        testName: block.name,
        message: `Test "${block.name}" asserts only mock call counts (${mockAssertions}) with 0 state assertions`,
        evidence: rawLines[block.startLine - 1]?.trim() || block.name,
        fix: 'Assert return values or state changes in addition to mock invocations.',
      });
    }

    const loc = Math.max(1, block.endLine - block.startLine + 1);
    testCases.push({
      name: block.name,
      suite: block.suite,
      file: relFile,
      line: block.startLine,
      endLine: block.endLine,
      framework,
      language: 'python',
      isAsync: block.isAsync,
      isSkipped: blockSkipped,
      isFocused: false,
      assertionCount,
      strongAssertions,
      weakAssertions,
      mockAssertions,
      mockSetupCount,
      snapshotAssertions: 0,
      oracleDensity: Number(((strongAssertions * 10) / loc).toFixed(2)),
      findingsCount: blockFindings,
    });
  }

  return {
    testCases,
    findings,
    testedSymbolsAndRefs,
    hasNegativeAssertions,
  };
}
