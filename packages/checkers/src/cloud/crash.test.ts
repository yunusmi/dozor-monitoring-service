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

interface HostileLine {
  readonly hostile: string;
  readonly tls: boolean;
  readonly end: 'fin' | 'rst';
  readonly limit: number;
  readonly kind: string;
  readonly status?: number;
  readonly state?: string;
  readonly wire?: number;
  readonly ok?: boolean;
  readonly code?: string | null;
}

let exit: { readonly code: number | null; readonly stderr: string };
let lines: readonly Line[] = [];
let hostile: readonly HostileLine[] = [];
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
  const parsed = all.map((line) => JSON.parse(line) as Line | HostileLine);
  lines = parsed.filter((line): line is Line => !('hostile' in line));
  hostile = parsed.filter((line): line is HostileLine => 'hostile' in line);
}, 300_000);

describe('a monitored server cannot end the process', () => {
  it('the process ends by itself, after the last case and without an error', () => {
    expect(exit).toEqual({ code: 0, stderr: '' });
    expect(last).toBe('done');
    // 2 (TLS) x 3 limits x 3 encodings x 3 sizes x 2 framings x (FIN, RST), and 6 late resets
    expect(lines).toHaveLength(222);
    // 2 (TLS) x (4 names x 4 places + 2 limits x 2 ends + 3 others)
    expect(hostile).toHaveLength(46);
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

describe('odd headers and framing are ordinary answers', () => {
  const named = (prefix: string): readonly HostileLine[] => hostile.filter((line) => line.hostile.startsWith(prefix));

  it('a header with a name of the object prototype: the JSON condition is judged as usual', () => {
    expect(named('header ').filter((line) => !line.hostile.endsWith('in 103'))).toHaveLength(8);
    for (const line of named('header ')) expect(line).toMatchObject({ kind: 'response', status: 200, state: 'complete' });
    for (const line of named('header ').filter((l) => !l.hostile.endsWith('in 103'))) expect(line.ok).toBe(true);
  });

  it('the same names in trailers and in a redirect', () => {
    for (const line of named('trailer ')) expect(line).toMatchObject({ kind: 'response', status: 200, state: 'complete', wire: 2 });
    for (const line of named('redirect with ')) expect(line).toMatchObject({ kind: 'response', status: 302, ok: false });
  });

  it('one-byte chunks are cut at the limit, also when the connection is reset behind them', () => {
    const chunks = named('one-byte chunks');
    expect(chunks).toHaveLength(8);
    for (const line of chunks) {
      if (line.end === 'fin') expect(line).toMatchObject({ kind: 'response', state: 'truncated', wire: line.limit });
      // a reset may come before the limit is read: a failure of the target, never a crash or a complete body
      else if (line.kind === 'failed') expect(line.code).toBe('ECONNRESET');
      else expect(line).toMatchObject({ kind: 'response', state: 'truncated', wire: line.limit });
    }
  });

  it('chunk extensions, a flood of 103 answers, an upgrade', () => {
    for (const line of named('chunk extensions')) expect(line).toMatchObject({ kind: 'response', state: 'complete', wire: 100 });
    for (const line of named('103 flood')) expect(line).toMatchObject({ kind: 'response', status: 200, wire: 2 });
    for (const line of named('upgrade')) expect(line).toMatchObject({ kind: 'failed', code: 'ERR_UNEXPECTED_UPGRADE' });
  });
});
