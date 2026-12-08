import fs from 'node:fs';
import path from 'node:path';
import { runCommandSync } from './exec.js';

export const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-test',
  'build',
  'coverage',
  '.testlens',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  'env',
  '.next',
  '.nuxt',
  'target',
]);

export const TS_JS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
export const PY_EXTENSIONS = new Set(['.py']);
export const ANALYZABLE_EXTENSIONS = new Set([...TS_JS_EXTENSIONS, ...PY_EXTENSIONS]);

export interface DiscoveredFiles {
  rootDir: string;
  testFiles: string[];
  sourceFiles: string[];
  allAnalyzableFiles: string[];
}

export function toPosixRel(rootDir: string, fullPath: string): string {
  return path.relative(rootDir, fullPath).replace(/\\/g, '/');
}

export function isTestFilePath(relPosixPath: string): boolean {
  const lower = relPosixPath.toLowerCase();
  const base = path.posix.basename(lower);
  if (/\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(base)) {
    return true;
  }
  if (/^(test_.*\.py|.*_test\.py)$/i.test(base)) {
    return true;
  }
  if (/(^|\/)(__tests__|test|tests)\//i.test(lower)) {
    if (base.endsWith('.d.ts') || base === 'conftest.py' || base === '__init__.py') {
      return false;
    }
    if (/(^|\/)(helpers?|fixtures?|utils?|mocks?|setup)\./i.test(lower)) {
      return false;
    }
    return ANALYZABLE_EXTENSIONS.has(path.posix.extname(base));
  }
  return false;
}

export function isSourceFilePath(relPosixPath: string): boolean {
  const base = path.posix.basename(relPosixPath).toLowerCase();
  if (base.endsWith('.d.ts')) return false;
  if (isTestFilePath(relPosixPath)) return false;
  const ext = path.posix.extname(base);
  if (!ANALYZABLE_EXTENSIONS.has(ext)) return false;
  if (/^(vite|vitest|jest|eslint|prettier|rollup|webpack|tailwind|postcss)\.config\./i.test(base)) {
    return false;
  }
  return true;
}

export function getGitChangedFiles(rootDir: string, baseRef?: string): Set<string> {
  const changed = new Set<string>();
  const statusRes = runCommandSync('git status --porcelain', rootDir, 10_000);
  if (statusRes.exitCode === 0) {
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const rawPath = line.slice(3).trim();
      const arrowIdx = rawPath.indexOf(' -> ');
      const cleaned = (arrowIdx >= 0 ? rawPath.slice(arrowIdx + 4) : rawPath).replace(/^"|"$/g, '');
      if (cleaned) changed.add(cleaned.replace(/\\/g, '/'));
    }
  }

  const ref = baseRef || 'HEAD';
  const diffRes = runCommandSync(`git diff --name-only ${ref}`, rootDir, 10_000);
  if (diffRes.exitCode === 0) {
    for (const line of diffRes.stdout.split(/\r?\n/)) {
      const cleaned = line.trim();
      if (cleaned) changed.add(cleaned.replace(/\\/g, '/'));
    }
  }

  return changed;
}

export function discoverProjectFiles(
  rootDir: string,
  options: { files?: string[]; diffOnly?: boolean; diffBase?: string } = {}
): DiscoveredFiles {
  const resolvedRoot = path.resolve(rootDir);
  const collected: string[] = [];

  if (options.files && options.files.length > 0) {
    for (const target of options.files) {
      const absTarget = path.resolve(resolvedRoot, target);
      if (!fs.existsSync(absTarget)) continue;
      const stat = fs.statSync(absTarget);
      if (stat.isFile()) {
        collected.push(absTarget);
      } else if (stat.isDirectory()) {
        walkDir(absTarget, collected);
      }
    }
  } else {
    walkDir(resolvedRoot, collected);
  }

  let changedSet: Set<string> | null = null;
  if (options.diffOnly) {
    changedSet = getGitChangedFiles(resolvedRoot, options.diffBase);
  }

  const testFiles: string[] = [];
  const sourceFiles: string[] = [];
  const allAnalyzableFiles: string[] = [];

  const uniqueSorted = [...new Set(collected)].sort((a, b) =>
    toPosixRel(resolvedRoot, a).localeCompare(toPosixRel(resolvedRoot, b))
  );

  for (const absPath of uniqueSorted) {
    const rel = toPosixRel(resolvedRoot, absPath);
    const ext = path.extname(absPath).toLowerCase();
    if (!ANALYZABLE_EXTENSIONS.has(ext) || rel.endsWith('.d.ts')) continue;

    if (isTestFilePath(rel)) {
      if (!changedSet || changedSet.has(rel)) {
        testFiles.push(rel);
      }
      allAnalyzableFiles.push(rel);
    } else if (isSourceFilePath(rel)) {
      sourceFiles.push(rel);
      allAnalyzableFiles.push(rel);
    }
  }

  return {
    rootDir: resolvedRoot,
    testFiles,
    sourceFiles,
    allAnalyzableFiles,
  };
}

function walkDir(dirPath: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkDir(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

export function resolveProjectTestCommand(rootDir: string, explicitCmd?: string): string {
  if (explicitCmd && explicitCmd.trim().length > 0) {
    return explicitCmd.trim();
  }

  const pkgPath = path.join(rootDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        scripts?: Record<string, string>;
      };
      if (pkg.scripts?.test && !/no test specified/i.test(pkg.scripts.test)) {
        const script = pkg.scripts.test.trim();
        const isSimpleDirectCmd =
          /^(node|vitest|jest|mocha|python|pytest)\s+/i.test(script) &&
          !/(&&|\|\||;|\||>|<|\bnpm\b)/i.test(script);
        return isSimpleDirectCmd ? script : 'npm test';
      }
    } catch {
      // Fall through to defaults.
    }
    return 'node --test';
  }

  if (fs.existsSync(path.join(rootDir, 'pyproject.toml')) || fs.existsSync(path.join(rootDir, 'pytest.ini'))) {
    return 'python -m pytest';
  }

  return 'node --test';
}
