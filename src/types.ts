export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export type OutputFormat = 'text' | 'json' | 'sarif' | 'markdown';

export type RuleId =
  | 'TL-NOASSERT-001'
  | 'TL-CATCH-001'
  | 'TL-ASYNC-001'
  | 'TL-TAUT-001'
  | 'TL-MOCK-001'
  | 'TL-SKIP-001'
  | 'TL-WEAK-001'
  | 'TL-FLAKY-001'
  | 'TL-SNAP-001'
  | 'TL-UNCOV-001'
  | 'TL-ERRPATH-001';

export interface RuleMetadata {
  id: RuleId;
  name: string;
  defaultSeverity: Severity;
  description: string;
  helpUri?: string;
}

export interface Finding {
  ruleId: RuleId;
  severity: Severity;
  file: string;
  line: number;
  column: number;
  endLine?: number;
  testName?: string;
  message: string;
  evidence: string;
  fix: string;
}

export interface TestCaseSummary {
  name: string;
  suite?: string;
  file: string;
  line: number;
  endLine: number;
  framework: 'node:test' | 'vitest' | 'jest' | 'mocha' | 'pytest' | 'unittest' | 'generic';
  language: 'typescript' | 'javascript' | 'python';
  isAsync: boolean;
  isSkipped: boolean;
  isFocused: boolean;
  assertionCount: number;
  strongAssertions: number;
  weakAssertions: number;
  mockAssertions: number;
  mockSetupCount: number;
  snapshotAssertions: number;
  oracleDensity: number;
  findingsCount: number;
}

export interface SourceSymbolInfo {
  symbol: string;
  kind: 'function' | 'class' | 'method' | 'variable';
  language: 'typescript' | 'javascript' | 'python';
  file: string;
  line: number;
  exported: boolean;
  branchCount: number;
  throwCount: number;
  matchedTestFiles: string[];
  hasNegativeTest: boolean;
}

export interface AuditSummary {
  totalTestFiles: number;
  totalSourceFiles: number;
  totalTestCases: number;
  skippedTests: number;
  focusedTests: number;
  assertionlessTests: number;
  strongAssertions: number;
  weakAssertions: number;
  mockAssertions: number;
  averageOracleDensity: number;
  mockToBehaviorRatio: number;
  exportedSymbols: number;
  coveredExportedSymbols: number;
  countsBySeverity: Record<Severity, number>;
}

export interface AuditOptions {
  rootDir: string;
  files?: string[];
  diffOnly?: boolean;
  diffBase?: string;
  includeSourceCoverage?: boolean;
  failOn?: Severity;
  minScore?: number;
}

export interface AuditReport {
  tool: 'testlens';
  version: string;
  rootDir: string;
  passed: boolean;
  score: number;
  grade: 'A' | 'B' | 'C' | 'D' | 'F';
  failOn: Severity;
  minScore: number;
  summary: AuditSummary;
  testCases: TestCaseSummary[];
  sourceSymbols: SourceSymbolInfo[];
  findings: Finding[];
  durationMs: number;
}

export type MutantKind =
  | 'equality'
  | 'relational'
  | 'logical'
  | 'arithmetic'
  | 'boolean-literal'
  | 'unary-negate'
  | 'conditional-branch'
  | 'boundary-zero';

export interface MutantSpec {
  id: string;
  file: string;
  line: number;
  column: number;
  kind: MutantKind;
  operatorBefore: string;
  operatorAfter: string;
  start: number;
  end: number;
  replacement: string;
  snippetBefore: string;
  snippetAfter: string;
}

export type MutantStatus = 'killed' | 'survived' | 'timeout' | 'compile-error' | 'error';

export interface MutantResult {
  mutant: MutantSpec;
  status: MutantStatus;
  durationMs: number;
  exitCode: number | null;
  diagnostic?: string;
}

export interface MutateOptions {
  rootDir: string;
  targets?: string[];
  testCmd?: string;
  maxMutants?: number;
  minMutationScore?: number;
  timeoutMs?: number;
  concurrency?: number;
  diffOnly?: boolean;
  diffBase?: string;
  lines?: { start: number; end: number };
  listOnly?: boolean;
}

export interface MutationReport {
  tool: 'testlens';
  version: string;
  rootDir: string;
  testCmd: string;
  passed: boolean;
  baselinePassed: boolean;
  baselineExitCode: number | null;
  baselineDurationMs: number;
  mutationScore: number;
  minMutationScore: number;
  totalGenerated: number;
  evaluatedMutants: number;
  killed: number;
  survived: number;
  timeout: number;
  compileErrors: number;
  errors: number;
  results: MutantResult[];
  durationMs: number;
}

export interface VerifyReproOptions {
  rootDir: string;
  testCmd: string;
  baselineRef?: string;
  targetFile?: string;
  beforeFile?: string;
  testFiles?: string[];
  timeoutMs?: number;
}

export interface RegressionVerifyResult {
  tool: 'testlens';
  version: string;
  rootDir: string;
  passed: boolean;
  verdict: 'RED_TO_GREEN_VERIFIED' | 'ALWAYS_GREEN_THEATER' | 'HEAD_FAILS' | 'BASELINE_ERROR';
  testCmd: string;
  baselineSource: string;
  restoredFiles: string[];
  baselineExitCode: number | null;
  headExitCode: number | null;
  baselineDurationMs: number;
  headDurationMs: number;
  diagnosis: string;
  durationMs: number;
}

export interface GateOptions {
  rootDir: string;
  failOn?: Severity;
  minScore?: number;
  minMutationScore?: number;
  mutateTargets?: string[];
  testCmd?: string;
  maxMutants?: number;
  runMutation?: boolean;
  diffOnly?: boolean;
}

export interface GateReport {
  tool: 'testlens';
  version: string;
  passed: boolean;
  audit: AuditReport;
  mutation?: MutationReport;
  durationMs: number;
}
