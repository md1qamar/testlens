import { execFileSync, spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

export interface CommandOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

function createCleanEnv(cwd: string, extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(extraEnv || {}) };
  // Prevent nested `node --test` invocations inside `npm test` from attaching to parent test runner IPC.
  delete env.NODE_TEST_CONTEXT;
  const localBin = path.join(cwd, 'node_modules', '.bin');
  const currentPath = env.PATH || env.Path || '';
  env.PATH = currentPath ? `${localBin}${path.delimiter}${currentPath}` : localBin;
  return env;
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      // Process already exited.
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process already exited.
    }
  }
}

export function runCommandSync(
  command: string,
  cwd: string,
  timeoutMs = 30_000,
  extraEnv?: NodeJS.ProcessEnv
): CommandOutput {
  const start = Date.now();
  const res = spawnSync(command, {
    cwd,
    env: createCleanEnv(cwd, extraEnv),
    shell: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });

  const timedOut = Boolean(res.error && (res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT');
  return {
    exitCode: timedOut ? null : res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || (res.error ? res.error.message : ''),
    timedOut,
    durationMs: Date.now() - start,
  };
}

export function runCommandAsync(
  command: string,
  cwd: string,
  timeoutMs = 30_000,
  extraEnv?: NodeJS.ProcessEnv
): Promise<CommandOutput> {
  return new Promise((resolve) => {
    const start = Date.now();
    const isWin = process.platform === 'win32';

    const child = spawn(command, {
      cwd,
      env: createCleanEnv(cwd, extraEnv),
      shell: true,
      windowsHide: true,
      detached: !isWin,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 32_768) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 32_768) stderr += chunk.toString('utf8');
    });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: timedOut ? null : code,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - start,
      });
    };

    child.on('error', (err) => {
      stderr += err.message;
      finish(1);
    });

    child.on('close', (code) => {
      finish(code);
    });
  });
}
