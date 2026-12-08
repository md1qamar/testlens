import fs from 'node:fs';
import path from 'node:path';
import { discoverProjectFiles } from './discovery.js';
import { auditPythonTestFile } from './py-test-auditor.js';
import { analyzeSourceCoverage } from './source-coverage.js';
import { auditTypeScriptTestFile } from './ts-test-auditor.js';
import type {
  AuditOptions,
  AuditReport,
  AuditSummary,
  Finding,
  Severity,
  SourceSymbolInfo,
  TestCaseSummary,
} from './types.js';

export const VERSION = '0.1.0';

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

const SEVERITY_PENALTY: Record<Severity, number> = {
  critical: 18,
  high: 10,
  medium: 5,
  low: 2,
  info: 0,
};

export function severityMeetsThreshold(severity: Severity, threshold: Severity): boolean {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[threshold];
}

function computeGrade(score: number): AuditReport['grade'] {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 55) return 'D';
  return 'F';
}

export function runAudit(options: AuditOptions): AuditReport {
  const startedAt = Date.now();
  const rootDir = path.resolve(options.rootDir);
  const failOn: Severity = options.failOn ?? 'high';
  const minScore = options.minScore ?? 70;

  const discovered = discoverProjectFiles(rootDir, {
    files: options.files,
    diffOnly: options.diffOnly,
    diffBase: options.diffBase,
  });

  const testCases: TestCaseSummary[] = [];
  const findings: Finding[] = [];
  const testRefsByFile = new Map<string, { refs: Set<string>; hasNegativeAssertions: boolean }>();

  for (const relFile of discovered.testFiles) {
    const absPath = path.join(rootDir, relFile);
    let content = '';
    try {
      content = fs.readFileSync(absPath, 'utf8');
    } catch {
      continue;
    }

    const res = relFile.endsWith('.py')
      ? auditPythonTestFile(relFile, content)
      : auditTypeScriptTestFile(relFile, content);

    testCases.push(...res.testCases);
    findings.push(...res.findings);
    testRefsByFile.set(relFile, {
      refs: res.testedSymbolsAndRefs,
      hasNegativeAssertions: res.hasNegativeAssertions,
    });
  }

  let sourceSymbols: SourceSymbolInfo[] = [];
  const explicitFileScoped = Boolean(
    options.files?.length &&
      options.files.every((target) => {
        const abs = path.resolve(rootDir, target);
        return fs.existsSync(abs) && fs.statSync(abs).isFile();
      })
  );
  const includeSourceCoverage = options.includeSourceCoverage ?? (!explicitFileScoped && !options.diffOnly);

  if (includeSourceCoverage && discovered.sourceFiles.length > 0 && discovered.testFiles.length > 0) {
    const cov = analyzeSourceCoverage(rootDir, discovered.sourceFiles, testRefsByFile);
    sourceSymbols = cov.symbols;
    findings.push(...cov.findings);
  }

  findings.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;
    const fileDiff = a.file.localeCompare(b.file);
    if (fileDiff !== 0) return fileDiff;
    return a.line - b.line;
  });

  const countsBySeverity: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };

  let rawPenalty = 0;
  for (const f of findings) {
    countsBySeverity[f.severity]++;
    rawPenalty += SEVERITY_PENALTY[f.severity];
  }

  const totalTests = testCases.length;
  const skippedTests = testCases.filter((t) => t.isSkipped).length;
  const focusedTests = testCases.filter((t) => t.isFocused).length;
  const assertionlessTests = testCases.filter((t) => !t.isSkipped && t.assertionCount === 0).length;
  const strongAssertions = testCases.reduce((sum, t) => sum + t.strongAssertions, 0);
  const weakAssertions = testCases.reduce((sum, t) => sum + t.weakAssertions, 0);
  const mockAssertions = testCases.reduce((sum, t) => sum + t.mockAssertions, 0);

  const avgDensity =
    totalTests > 0
      ? Number((testCases.reduce((s, t) => s + t.oracleDensity, 0) / totalTests).toFixed(2))
      : 0;
  const mockToBehaviorRatio =
    strongAssertions + mockAssertions > 0
      ? Number((mockAssertions / (strongAssertions + mockAssertions)).toFixed(2))
      : 0;

  const exportedSymbols = sourceSymbols.length;
  const coveredExportedSymbols = sourceSymbols.filter((s) => s.matchedTestFiles.length > 0).length;

  // Normalize penalty smoothly when suites are large, while still flagging concentrated test theater sharply.
  const scaleDivisor = totalTests > 15 ? Math.sqrt(totalTests / 15) : 1;
  const score = Math.max(0, Math.min(100, Math.round(100 - rawPenalty / scaleDivisor)));
  const grade = computeGrade(score);

  const thresholdTriggered = findings.some((f) => severityMeetsThreshold(f.severity, failOn));
  const passed = !thresholdTriggered && score >= minScore;

  const summary: AuditSummary = {
    totalTestFiles: discovered.testFiles.length,
    totalSourceFiles: discovered.sourceFiles.length,
    totalTestCases: totalTests,
    skippedTests,
    focusedTests,
    assertionlessTests,
    strongAssertions,
    weakAssertions,
    mockAssertions,
    averageOracleDensity: avgDensity,
    mockToBehaviorRatio,
    exportedSymbols,
    coveredExportedSymbols,
    countsBySeverity,
  };

  return {
    tool: 'testlens',
    version: VERSION,
    rootDir,
    passed,
    score,
    grade,
    failOn,
    minScore,
    summary,
    testCases,
    sourceSymbols,
    findings,
    durationMs: Date.now() - startedAt,
  };
}
