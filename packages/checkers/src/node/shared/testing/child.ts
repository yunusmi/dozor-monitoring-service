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
  /** Longest time the event loop did not turn in a case, ms, and the case. */
  readonly blockedMs: number;
  readonly blockedBy: string;
  /** Largest growth of the resident memory in a case, MiB, and the case. */
  readonly grownMiB: number;
  readonly grownBy: string;
  readonly slowestMs: number;
  readonly slowestBy: string;
  readonly totalMs: number;
  readonly openSockets: number;
  readonly timers: number;
  readonly notes: readonly string[];
}

/** Bounds of every hostile case. A machine under load is slower, a product of sizes is slower by orders of magnitude. */
export const LIMITS = { blockedMs: 1500, grownMiB: 450 } as const;

/** The report of a child that ended by itself and without any error output; everything else throws. */
export function childReport(result: ChildResult): ChildReport {
  if (result.code !== 0 || result.killed || result.stderr !== '') throw new Error(`child: ${JSON.stringify(result).slice(0, 4000)}`);
  return JSON.parse(result.stdout) as ChildReport;
}

export function runChild(script: URL, deadlineMs: number, env: Readonly<Record<string, string>> = {}): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    // A heap far below the usual default: what one target makes the process keep must fit several times.
    const child = spawn(process.execPath, ['--max-old-space-size=512', '--disable-warning=ExperimentalWarning', '--experimental-strip-types', fileURLToPath(script)], {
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
