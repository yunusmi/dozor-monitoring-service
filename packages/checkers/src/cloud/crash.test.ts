// Exceptions inside socket events end the process, so the cases run in a process of their own: testing/crash-child.ts.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

interface Line {
  readonly encoding: string;
  readonly size: number;
  readonly framing: 'length' | 'close';
  readonly end: 'fin' | 'rst' | 'late-rst';
  readonly limit: number;
  readonly tls: boolean;
  readonly sent: number;
  readonly kind: string;
  readonly state?: string;
  readonly wire?: number;
  readonly code?: string | null;
}

let exit: { readonly code: number | null; readonly stderr: string };
let lines: readonly Line[] = [];
let last = '';

beforeAll(async () => {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', fileURLToPath(new URL('./testing/crash-child.ts', import.meta.url))]);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  exit = { code, stderr };
  const all = stdout.trim().split('\n');
  last = all.pop() ?? '';
  lines = all.map((line) => JSON.parse(line) as Line);
}, 240_000);

describe('a monitored server cannot end the process', () => {
  it('the process ends by itself, after the last case and without an error', () => {
    expect(exit).toEqual({ code: 0, stderr: '' });
    expect(last).toBe('done');
    // 2 (TLS) x 3 limits x 3 encodings x 3 sizes x 2 framings x (FIN, RST), and 6 late resets
    expect(lines).toHaveLength(222);
  });

  it('FIN behind the body: the answer is complete, or cut at the limit', () => {
    const fin = lines.filter((line) => line.end === 'fin');
    expect(fin).toHaveLength(108);
    for (const line of fin) {
      expect(line).toMatchObject({ kind: 'response', wire: Math.min(line.sent, line.limit) });
      const cut = line.sent > line.limit || line.size > line.limit;
      expect(line.state).toBe(cut ? 'truncated' : 'complete');
    }
  });

  it('RST behind the body: never a complete answer that is not complete', () => {
    const rst = lines.filter((line) => line.end === 'rst');
    expect(rst).toHaveLength(108);
    for (const line of rst) {
      if (line.kind === 'failed') expect(line.code).toBe('ECONNRESET');
      else expect(line.kind).toBe('response');
      if (line.state === 'complete') expect(line).toMatchObject({ framing: 'length', wire: line.sent });
      if (line.state === 'truncated') expect(line.wire).toBe(Math.min(line.sent, line.limit));
    }
  });

  it('a reset after everything has been read: a framed body is complete, a close-delimited one is not', () => {
    const late = lines.filter((line) => line.end === 'late-rst');
    expect(late.map((line) => [line.encoding, line.framing, line.kind, line.state ?? line.code])).toEqual(
      ['identity', 'gzip', 'br'].flatMap((encoding) => [
        [encoding, 'length', 'response', 'complete'],
        [encoding, 'close', 'failed', 'ECONNRESET'],
      ]),
    );
  });
});
