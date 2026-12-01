// Test code only: runs a script in a process of its own with an external deadline. A throw inside a socket event or a
// synchronous loop cannot be seen from inside.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export interface ChildResult {
  readonly code: number | null;
  readonly killed: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ChildReport {
  readonly cases: number;
  readonly outcomes: Readonly<Record<string, number>>;
  /** Longest time the event loop did not turn, ms. */
  readonly blockedMs: number;
  /** Growth of the resident memory over the start, MiB. */
  readonly grownMiB: number;
  readonly openSockets: number;
  readonly timers: number;
  readonly notes: readonly string[];
}

export function runChild(script: URL, deadlineMs: number, env: Readonly<Record<string, string>> = {}): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', fileURLToPath(script)], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
    }, deadlineMs);
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, killed, stdout, stderr });
    });
  });
}
