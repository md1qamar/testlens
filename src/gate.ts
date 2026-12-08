import { runAudit } from './audit.js';
import { runMutationTesting } from './mutator.js';
import type { GateOptions, GateReport } from './types.js';

export const VERSION = '0.1.0';

export async function runGate(options: GateOptions): Promise<GateReport> {
  const startedAt = Date.now();
  const audit = runAudit({
    rootDir: options.rootDir,
    failOn: options.failOn,
    minScore: options.minScore,
    diffOnly: options.diffOnly,
  });

  let mutation;
  if (options.runMutation) {
    mutation = await runMutationTesting({
      rootDir: options.rootDir,
      targets: options.mutateTargets,
      testCmd: options.testCmd,
      maxMutants: options.maxMutants ?? 25,
      minMutationScore: options.minMutationScore ?? 70,
      diffOnly: options.diffOnly,
    });
  }

  const passed = audit.passed && (mutation ? mutation.passed : true);

  return {
    tool: 'testlens',
    version: VERSION,
    passed,
    audit,
    mutation,
    durationMs: Date.now() - startedAt,
  };
}
