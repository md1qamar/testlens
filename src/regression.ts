import fs from 'node:fs';
import path from 'node:path';
import { isSourceFilePath, isTestFilePath, resolveProjectTestCommand } from './discovery.js';
import { runCommandAsync, runCommandSync } from './exec.js';
import { createSandboxCopy, removeSandboxCopy } from './mutator.js';
import type { RegressionVerifyResult, VerifyReproOptions } from './types.js';

export const VERSION = '0.1.0';

function getGitChangedAll(rootDir: string, baselineRef: string): string[] {
  const files = new Set<string>();
  const diffRes = runCommandSync(`git diff --name-only ${baselineRef}`, rootDir, 10_000);
  if (diffRes.exitCode === 0) {
    for (const line of diffRes.stdout.split(/\r?\n/)) {
      const cleaned = line.trim().replace(/\\/g, '/');
      if (cleaned) files.add(cleaned);
    }
  }
  const statusRes = runCommandSync('git status --porcelain', rootDir, 10_000);
  if (statusRes.exitCode === 0) {
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const raw = line.slice(3).trim();
      const arrow = raw.indexOf(' -> ');
      const cleaned = (arrow >= 0 ? raw.slice(arrow + 4) : raw).replace(/^"|"$/g, '').replace(/\\/g, '/');
      if (cleaned) files.add(cleaned);
    }
  }
  return [...files].sort();
}

export async function verifyRegressionRepro(options: VerifyReproOptions): Promise<RegressionVerifyResult> {
  const startedAt = Date.now();
  const rootDir = path.resolve(options.rootDir);
  const testCmd = resolveProjectTestCommand(rootDir, options.testCmd);
  const timeoutMs = options.timeoutMs ?? 60_000;

  let sandboxRoot = '';
  try {
    sandboxRoot = createSandboxCopy(rootDir);

    // 1. Verify current HEAD passes first
    const headRun = await runCommandAsync(testCmd, sandboxRoot, timeoutMs);
    if (headRun.timedOut || headRun.exitCode !== 0) {
      return {
        tool: 'testlens',
        version: VERSION,
        rootDir,
        passed: false,
        verdict: 'HEAD_FAILS',
        testCmd,
        baselineSource: options.beforeFile || options.baselineRef || 'HEAD~1',
        restoredFiles: [],
        baselineExitCode: null,
        headExitCode: headRun.exitCode,
        baselineDurationMs: 0,
        headDurationMs: headRun.durationMs,
        diagnosis: `Current workspace tests failed under "${testCmd}" (exit ${headRun.exitCode}); regression must pass on fixed code first.`,
        durationMs: Date.now() - startedAt,
      };
    }

    const restoredFiles: string[] = [];
    let baselineSource = '';

    // 2. Restore pre-fix source files in the isolated sandbox while keeping current tests intact
    if (options.targetFile && options.beforeFile) {
      const relTarget = path.relative(rootDir, path.resolve(rootDir, options.targetFile)).replace(/\\/g, '/');
      const absBefore = path.resolve(rootDir, options.beforeFile);
      if (!fs.existsSync(absBefore)) {
        return {
          tool: 'testlens',
          version: VERSION,
          rootDir,
          passed: false,
          verdict: 'BASELINE_ERROR',
          testCmd,
          baselineSource: absBefore,
          restoredFiles: [],
          baselineExitCode: null,
          headExitCode: headRun.exitCode,
          baselineDurationMs: 0,
          headDurationMs: headRun.durationMs,
          diagnosis: `Before-fix file not found: ${absBefore}`,
          durationMs: Date.now() - startedAt,
        };
      }
      const dst = path.join(sandboxRoot, relTarget);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(absBefore, dst);
      restoredFiles.push(relTarget);
      baselineSource = options.beforeFile;
    } else {
      const baselineRef = options.baselineRef || 'HEAD~1';
      baselineSource = baselineRef;

      const refVerify = runCommandSync(`git rev-parse --verify ${baselineRef}`, rootDir, 10_000);
      if (refVerify.exitCode !== 0) {
        return {
          tool: 'testlens',
          version: VERSION,
          rootDir,
          passed: false,
          verdict: 'BASELINE_ERROR',
          testCmd,
          baselineSource,
          restoredFiles: [],
          baselineExitCode: null,
          headExitCode: headRun.exitCode,
          baselineDurationMs: 0,
          headDurationMs: headRun.durationMs,
          diagnosis: `Git baseline ref "${baselineRef}" could not be resolved.`,
          durationMs: Date.now() - startedAt,
        };
      }

      const explicitTests = new Set(
        (options.testFiles || []).map((t) =>
          path.relative(rootDir, path.resolve(rootDir, t)).replace(/\\/g, '/')
        )
      );

      const changed = getGitChangedAll(rootDir, baselineRef);
      const sourceTargets = options.targetFile
        ? [path.relative(rootDir, path.resolve(rootDir, options.targetFile)).replace(/\\/g, '/')]
        : changed.filter((rel) => !explicitTests.has(rel) && !isTestFilePath(rel) && isSourceFilePath(rel));

      if (sourceTargets.length === 0) {
        return {
          tool: 'testlens',
          version: VERSION,
          rootDir,
          passed: false,
          verdict: 'BASELINE_ERROR',
          testCmd,
          baselineSource,
          restoredFiles: [],
          baselineExitCode: null,
          headExitCode: headRun.exitCode,
          baselineDurationMs: 0,
          headDurationMs: headRun.durationMs,
          diagnosis: `No modified non-test source files found between "${baselineRef}" and working tree. Pass --target-file + --before-file or a baseline ref with source changes.`,
          durationMs: Date.now() - startedAt,
        };
      }

      for (const rel of sourceTargets) {
        const showRes = runCommandSync(`git show ${baselineRef}:${rel}`, rootDir, 10_000);
        const dst = path.join(sandboxRoot, rel);
        if (showRes.exitCode === 0) {
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, showRes.stdout, 'utf8');
          restoredFiles.push(rel);
        } else if (fs.existsSync(dst)) {
          fs.rmSync(dst, { force: true });
          restoredFiles.push(`${rel} (removed)`);
        }
      }
    }

    // 3. Execute tests against pre-fix source + current regression tests
    const baseRun = await runCommandAsync(testCmd, sandboxRoot, timeoutMs);
    if (!baseRun.timedOut && baseRun.exitCode === 0) {
      return {
        tool: 'testlens',
        version: VERSION,
        rootDir,
        passed: false,
        verdict: 'ALWAYS_GREEN_THEATER',
        testCmd,
        baselineSource,
        restoredFiles,
        baselineExitCode: baseRun.exitCode,
        headExitCode: headRun.exitCode,
        baselineDurationMs: baseRun.durationMs,
        headDurationMs: headRun.durationMs,
        diagnosis: `Always-green test theater: "${testCmd}" STILL PASSED on pre-fix code (${baselineSource}). The test does not actually reproduce the fixed bug.`,
        durationMs: Date.now() - startedAt,
      };
    }

    return {
      tool: 'testlens',
      version: VERSION,
      rootDir,
      passed: true,
      verdict: 'RED_TO_GREEN_VERIFIED',
      testCmd,
      baselineSource,
      restoredFiles,
      baselineExitCode: baseRun.exitCode,
      headExitCode: headRun.exitCode,
      baselineDurationMs: baseRun.durationMs,
      headDurationMs: headRun.durationMs,
      diagnosis: `Verified RED -> GREEN: "${testCmd}" failed on pre-fix baseline (${baselineSource}, exit ${baseRun.exitCode}) and passed on current code.`,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    if (sandboxRoot) removeSandboxCopy(sandboxRoot);
  }
}
