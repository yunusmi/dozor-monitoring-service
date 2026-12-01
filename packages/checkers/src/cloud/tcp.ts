import type { CheckError } from '@dozor/core/checks';
import type { Socket } from 'node:net';
import { Deadline, isTimeout, raceSignal } from './clock.ts';
import { assertEnv, connectGuarded, emptyPhases, roundPhases } from './connect.ts';
import { NetworkError, RefusedError, outcomeOf, refusal } from './errors.ts';
import { parseHost } from './host.ts';
import { isPort } from './policy.ts';
import { Redactor, cleanText } from './redact.ts';
import type { Cancelled, Failure, Phases, ProbeEnv, Refusal } from './types.ts';

export const MAX_BANNER_BYTES = 256;

// checks.config of kind=tcp. The banner is a plain prefix of what the server says first, never a pattern.
export interface TcpCheckConfig {
  readonly host: string;
  readonly port: number;
  readonly banner?: string | undefined;
}

export interface TcpCheckOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

export interface TcpConnected {
  readonly kind: 'connected';
  readonly ok: boolean;
  readonly error: CheckError | null;
  // until the connection is established; waiting for the banner is not counted
  readonly latencyMs: number;
  readonly phases: Phases;
  // null: no banner is expected. `received` is customer data.
  readonly banner: { readonly ok: boolean; readonly received: string } | null;
}

export type TcpCheckResult = TcpConnected | Failure | Refusal | Cancelled;

// Reads until the prefix is confirmed or ruled out, at most as many bytes as the prefix has.
async function readBanner(socket: Socket, expected: Buffer, deadline: Deadline): Promise<Buffer> {
  let received = Buffer.alloc(0);
  const work = new Promise<Buffer>((resolve, reject) => {
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk.subarray(0, expected.length - received.length)]);
      if (received.length === expected.length || !expected.subarray(0, received.length).equals(received)) {
        socket.pause();
        resolve(received);
      }
    });
    socket.once('end', () => resolve(received));
    socket.once('error', reject);
    socket.once('close', () => reject(new NetworkError('ECONNRESET')));
  });
  return raceSignal(work, deadline.signal);
}

export async function runTcpCheck(env: ProbeEnv, config: TcpCheckConfig, options: TcpCheckOptions): Promise<TcpCheckResult> {
  assertEnv(env);
  const host = parseHost(config.host);
  const expected = config.banner === undefined ? null : Buffer.from(String(config.banner), 'utf8');
  if (host === null) return refusal(new RefusedError('host_invalid'));
  const bannerOk = expected === null || (typeof config.banner === 'string' && expected.length >= 1 && expected.length <= MAX_BANNER_BYTES);
  if (!isPort(config.port) || !bannerOk || !isTimeout(options.timeoutMs)) return refusal(new RefusedError('config_invalid'));

  const phases = emptyPhases();
  const deadline = new Deadline(env.clock, options.timeoutMs, options.signal);
  let socket: Socket | null = null;
  try {
    socket = await connectGuarded(env, host, config.port, deadline, phases);
    deadline.assertRunning();
    const latencyMs = Math.round(deadline.elapsedMs);
    const base = { kind: 'connected', latencyMs, phases: roundPhases(phases) } as const;
    if (expected === null) return { ...base, ok: true, error: null, banner: null };
    const bytes = await readBanner(socket, expected, deadline);
    deadline.assertRunning();
    const ok = bytes.equals(expected);
    const received = new Redactor([]).preview(cleanText(bytes.toString('utf8'), MAX_BANNER_BYTES), false, MAX_BANNER_BYTES);
    return { ...base, ok, error: ok ? null : { key: 'checks.tcp.banner_mismatch', text: null, params: { received } }, banner: { ok, received } };
  } catch (error) {
    return outcomeOf(error, deadline, options.timeoutMs, roundPhases(phases));
  } finally {
    socket?.destroy();
    deadline.dispose();
  }
}
