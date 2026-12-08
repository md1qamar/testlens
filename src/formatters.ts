import type {
  AuditReport,
  GateReport,
  MutationReport,
  OutputFormat,
  RegressionVerifyResult,
  RuleId,
  RuleMetadata,
  Severity,
} from './types.js';

export const RULE_CATALOG: Record<RuleId, RuleMetadata> = {
  'TL-NOASSERT-001': {
    id: 'TL-NOASSERT-001',
    name: 'AssertionlessTest',
    defaultSeverity: 'critical',
    description: 'Test executes code paths without any observable assertion.',
  },
  'TL-CATCH-001': {
    id: 'TL-CATCH-001',
    name: 'UnguardedTryCatchErrorTest',
    defaultSeverity: 'critical',
    description: 'try/catch test asserting an exception lacks an explicit fail guard inside the try block.',
  },
  'TL-ASYNC-001': {
    id: 'TL-ASYNC-001',
    name: 'UnawaitedAsyncAssertion',
    defaultSeverity: 'critical',
    description: 'Promise rejection or resolution assertion is neither awaited nor returned.',
  },
  'TL-TAUT-001': {
    id: 'TL-TAUT-001',
    name: 'TautologicalAssertion',
    defaultSeverity: 'high',
    description: 'Assertion compares identical values or trivial literal tautologies.',
  },
  'TL-MOCK-001': {
    id: 'TL-MOCK-001',
    name: 'MockTheater',
    defaultSeverity: 'high',
    description: 'Test mocks the unit under test, mirrors stubbed literals, or verifies only mock call counts.',
  },
  'TL-SKIP-001': {
    id: 'TL-SKIP-001',
    name: 'SkippedOrFocusedTest',
    defaultSeverity: 'high',
    description: 'Test or suite uses skip/todo/only modifiers that silently reduce CI coverage.',
  },
  'TL-WEAK-001': {
    id: 'TL-WEAK-001',
    name: 'WeakOracleOnly',
    defaultSeverity: 'medium',
    description: 'Test relies solely on existence or truthiness checks without exact value verification.',
  },
  'TL-FLAKY-001': {
    id: 'TL-FLAKY-001',
    name: 'FlakinessHazard',
    defaultSeverity: 'medium',
    description: 'Test depends on unseeded randomness, hardcoded ports, real network URLs, or wall-clock sleeps.',
  },
  'TL-SNAP-001': {
    id: 'TL-SNAP-001',
    name: 'SnapshotOnlyTest',
    defaultSeverity: 'low',
    description: 'Test relies exclusively on snapshots without semantic assertions.',
  },
  'TL-UNCOV-001': {
    id: 'TL-UNCOV-001',
    name: 'UncoveredBranchingExport',
    defaultSeverity: 'medium',
    description: 'Exported function/class with branching or throw logic is never referenced in any test file.',
  },
  'TL-ERRPATH-001': {
    id: 'TL-ERRPATH-001',
    name: 'MissingErrorPathTest',
    defaultSeverity: 'medium',
    description: 'Exported symbol contains throw/raise statements, but matching test files contain no error-path assertions.',
  },
};

function paint(text: string, code: string, color: boolean): string {
  return color ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function severityBadge(sev: Severity, color: boolean): string {
  const label = `[${sev.toUpperCase()}]`;
  if (!color) return label;
  if (sev === 'critical') return paint(label, '1;31', true);
  if (sev === 'high') return paint(label, '31', true);
  if (sev === 'medium') return paint(label, '33', true);
  if (sev === 'low') return paint(label, '36', true);
  return paint(label, '90', true);
}

function sarifLevel(sev: Severity): 'error' | 'warning' | 'note' {
  if (sev === 'critical' || sev === 'high') return 'error';
  if (sev === 'medium') return 'warning';
  return 'note';
}

export function formatAuditAsSarif(report: AuditReport): string {
  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'testlens',
            version: report.version,
            informationUri: 'https://github.com/md1qamar/testlens',
            rules: Object.values(RULE_CATALOG).map((rule) => ({
              id: rule.id,
              name: rule.name,
              shortDescription: { text: rule.description },
              defaultConfiguration: { level: sarifLevel(rule.defaultSeverity) },
            })),
          },
        },
        results: report.findings.map((f) => ({
          ruleId: f.ruleId,
          level: sarifLevel(f.severity),
          message: { text: `${f.message} Fix: ${f.fix}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                region: {
                  startLine: f.line,
                  startColumn: f.column,
                  endLine: f.endLine ?? f.line,
                },
              },
            },
          ],
        })),
      },
    ],
  };
  return JSON.stringify(sarif, null, 2);
}

export function formatAuditReport(
  report: AuditReport,
  format: OutputFormat,
  color = true
): string {
  if (format === 'json') return JSON.stringify(report, null, 2);
  if (format === 'sarif') return formatAuditAsSarif(report);

  if (format === 'markdown') {
    const lines: string[] = [
      `## testlens Audit Report — ${report.passed ? 'PASS' : 'FAIL'} (${report.score}/100, Grade ${report.grade})`,
      '',
      `| Metric | Value |`,
      `| --- | --- |`,
      `| Test Files / Source Files | ${report.summary.totalTestFiles} / ${report.summary.totalSourceFiles} |`,
      `| Test Cases (Skipped / Focused / 0-Assert) | ${report.summary.totalTestCases} (${report.summary.skippedTests} / ${report.summary.focusedTests} / ${report.summary.assertionlessTests}) |`,
      `| Assertions (Strong / Weak / Mock) | ${report.summary.strongAssertions} / ${report.summary.weakAssertions} / ${report.summary.mockAssertions} |`,
      `| Exported Symbols Covered | ${report.summary.coveredExportedSymbols}/${report.summary.exportedSymbols} |`,
      `| Findings (crit/high/med/low) | ${report.summary.countsBySeverity.critical}/${report.summary.countsBySeverity.high}/${report.summary.countsBySeverity.medium}/${report.summary.countsBySeverity.low} |`,
      '',
    ];
    if (report.findings.length > 0) {
      lines.push('### Findings', '');
      for (const f of report.findings) {
        lines.push(`- **[${f.severity.toUpperCase()}] ${f.ruleId}** \`${f.file}:${f.line}\` — ${f.message}`);
        lines.push(`  - Fix: ${f.fix}`);
      }
    } else {
      lines.push('No test-theater or assertion-oracle issues detected.');
    }
    return lines.join('\n');
  }

  const verdict = report.passed ? paint('PASS', '1;32', color) : paint('FAIL', '1;31', color);
  const s = report.summary;
  const lines: string[] = [
    `testlens v${report.version} :: ${verdict} (Test Integrity ${report.score}/100, Grade ${report.grade})`,
    `Scope: ${s.totalTestFiles} test file(s), ${s.totalTestCases} test(s), ${s.totalSourceFiles} source file(s) | Time: ${report.durationMs}ms`,
    `Oracles: strong=${s.strongAssertions}, weak=${s.weakAssertions}, mock=${s.mockAssertions} | avgDensity=${s.averageOracleDensity}/10LOC | mockRatio=${s.mockToBehaviorRatio}`,
    `Coverage: exportedSymbols=${s.coveredExportedSymbols}/${s.exportedSymbols} | skipped=${s.skippedTests}, focused=${s.focusedTests}, assertionless=${s.assertionlessTests}`,
    `Counts: critical=${s.countsBySeverity.critical}, high=${s.countsBySeverity.high}, medium=${s.countsBySeverity.medium}, low=${s.countsBySeverity.low} | failOn=${report.failOn}, minScore=${report.minScore}`,
  ];

  if (report.findings.length === 0) {
    lines.push('', paint('No test-quality or oracle-strength issues detected.', '32', color));
    return lines.join('\n');
  }

  lines.push('');
  for (const f of report.findings) {
    lines.push(`${severityBadge(f.severity, color)} ${f.ruleId} ${f.file}:${f.line}:${f.column}`);
    lines.push(`  ${f.message}`);
    if (f.evidence) lines.push(`  > ${f.evidence}`);
    lines.push(`  fix: ${f.fix}`);
  }
  return lines.join('\n');
}

export function formatMutationReport(
  report: MutationReport,
  format: Exclude<OutputFormat, 'sarif'>,
  color = true
): string {
  if (format === 'json') return JSON.stringify(report, null, 2);

  if (format === 'markdown') {
    const lines: string[] = [
      `## testlens Mutation Report — ${report.passed ? 'PASS' : 'FAIL'} (${report.mutationScore}%)`,
      '',
      `- Command: \`${report.testCmd}\``,
      `- Baseline: ${report.baselinePassed ? 'PASS' : 'FAIL'} (${report.baselineDurationMs}ms)`,
      `- Mutants: generated=${report.totalGenerated}, evaluated=${report.evaluatedMutants}, killed=${report.killed}, timeout=${report.timeout}, survived=${report.survived}, compileErrors=${report.compileErrors}`,
    ];
    const survivors = report.results.filter((r) => r.status === 'survived');
    if (survivors.length > 0) {
      lines.push('', '### Surviving Mutants (Test Suite Stayed Green)', '');
      for (const s of survivors) {
        lines.push(`- \`${s.mutant.file}:${s.mutant.line}\` [${s.mutant.kind}] \`${s.mutant.operatorBefore}\` -> \`${s.mutant.operatorAfter}\`: \`${s.mutant.snippetAfter}\``);
      }
    }
    return lines.join('\n');
  }

  const verdict = report.passed ? paint('PASS', '1;32', color) : paint('FAIL', '1;31', color);
  const lines: string[] = [
    `testlens mutate v${report.version} :: ${verdict} (Mutation Score ${report.mutationScore}%, threshold >= ${report.minMutationScore}%)`,
    `Command: ${report.testCmd} | Baseline: ${report.baselinePassed ? 'PASS' : 'FAIL'} (${report.baselineDurationMs}ms) | Total Time: ${report.durationMs}ms`,
    `Mutants: generated=${report.totalGenerated}, evaluated=${report.evaluatedMutants}, killed=${report.killed}, timeout=${report.timeout}, survived=${report.survived}, compileError=${report.compileErrors}, error=${report.errors}`,
  ];

  const survivors = report.results.filter((r) => r.status === 'survived');
  if (survivors.length > 0) {
    lines.push('', paint(`Surviving Mutants (${survivors.length}):`, '33', color));
    for (const s of survivors) {
      lines.push(`  [SURVIVED] ${s.mutant.id} ${s.mutant.file}:${s.mutant.line}:${s.mutant.column} (${s.mutant.kind}: ${s.mutant.operatorBefore} -> ${s.mutant.operatorAfter})`);
      lines.push(`    before: ${s.mutant.snippetBefore}`);
      lines.push(`    after:  ${s.mutant.snippetAfter}`);
    }
  } else if (report.baselinePassed && report.evaluatedMutants > 0) {
    lines.push('', paint('All evaluated AST mutants were killed by the test suite.', '32', color));
  }
  return lines.join('\n');
}

export function formatVerifyReproResult(
  res: RegressionVerifyResult,
  format: 'text' | 'json',
  color = true
): string {
  if (format === 'json') return JSON.stringify(res, null, 2);
  const verdict = res.passed ? paint(res.verdict, '1;32', color) : paint(res.verdict, '1;31', color);
  return [
    `testlens verify-repro v${res.version} :: ${verdict}`,
    `Command: ${res.testCmd} | Baseline: ${res.baselineSource} | Restored: ${res.restoredFiles.join(', ') || 'none'}`,
    `HEAD exit=${res.headExitCode} (${res.headDurationMs}ms) | Baseline exit=${res.baselineExitCode} (${res.baselineDurationMs}ms) | Time: ${res.durationMs}ms`,
    `Diagnosis: ${res.diagnosis}`,
  ].join('\n');
}

export function formatGateReport(
  report: GateReport,
  format: OutputFormat,
  color = true
): string {
  if (format === 'json') return JSON.stringify(report, null, 2);
  if (format === 'sarif') return formatAuditAsSarif(report.audit);

  const parts = [formatAuditReport(report.audit, format, color)];
  if (report.mutation) {
    parts.push('', formatMutationReport(report.mutation, format === 'markdown' ? 'markdown' : 'text', color));
  }
  const overall = report.passed ? paint('GATE PASS', '1;32', color) : paint('GATE FAIL', '1;31', color);
  parts.push('', `Overall: ${overall} (${report.durationMs}ms)`);
  return parts.join('\n');
}
