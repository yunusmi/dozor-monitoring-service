import type { Socket } from 'node:net';
import { type PeerCertificate, type SecureVersion, type TLSSocket, checkServerIdentity, connect as tlsConnect } from 'node:tls';
import { type Deadline, raceSignal } from './clock.ts';
import { guardSocket } from './dialer.ts';
import { NetworkError, RefusedError, networkCode } from './errors.ts';
import { type Host, hostText } from './host.ts';
import { type IpAddress, parseIp } from './ip.ts';
import { NetworkPolicy } from './policy.ts';
import type { Phases, ProbeEnv } from './types.ts';

export type MutablePhases = { -readonly [K in keyof Phases]: Phases[K] };

export const emptyPhases = (): MutablePhases => ({ dns: null, tcp: null, tls: null, ttfb: null });

const round = (ms: number | null): number | null => (ms === null ? null : Math.round(ms));

export const roundPhases = (p: Phases): Phases => ({ dns: round(p.dns), tcp: round(p.tcp), tls: round(p.tls), ttfb: round(p.ttfb) });

// A wrong environment is a mistake of the program and must never turn into a weaker check.
export function assertEnv(env: ProbeEnv): void {
  if (!(env.policy instanceof NetworkPolicy)) throw new RangeError('policy: create it with createNetworkPolicy');
  if (env.families.length === 0 || env.families.some((family) => family !== 4 && family !== 6)) {
    throw new RangeError('families: 4 and 6 only');
  }
  const { trust } = env;
  if (trust.kind !== 'system' && (trust.kind !== 'custom' || trust.ca.length === 0)) throw new RangeError('trust: no authorities');
}

export const MAX_ADDRESSES = 64;
const MAX_DIAL_ATTEMPTS = 4;

type FamilyAnswer = { readonly ok: true; readonly texts: readonly string[] } | { readonly ok: false; readonly code: string };

async function askFamily(env: ProbeEnv, name: string, type: 'A' | 'AAAA', deadline: Deadline): Promise<FamilyAnswer> {
  try {
    const timeoutMs = Math.max(1, Math.ceil(deadline.remainingMs));
    const answer = env.dns.query({ name, type, server: null, timeoutMs, signal: deadline.signal });
    return { ok: true, texts: await raceSignal(answer, deadline.signal) };
  } catch (error) {
    const code = error instanceof Error ? networkCode(error) : null;
    if (code === null) throw error;
    return { ok: false, code };
  }
}

// Resolves a host and checks EVERY answer: one forbidden address refuses the whole name, otherwise a mixed answer
// would let an attacker retry until the forbidden one is picked.
export async function resolveGuarded(
  env: ProbeEnv,
  host: Host,
  deadline: Deadline,
  phases: MutablePhases,
): Promise<readonly IpAddress[]> {
  if (host.kind === 'ip') {
    if (!env.policy.allowsAddress(host.ip)) throw new RefusedError('address_forbidden');
    return [host.ip];
  }
  const startedAt = env.clock.monotonicMs();
  const answers = await Promise.all([askFamily(env, host.name, 'A', deadline), askFamily(env, host.name, 'AAAA', deadline)]);
  phases.dns = env.clock.monotonicMs() - startedAt;
  const texts = answers.flatMap((answer) => (answer.ok ? answer.texts : []));
  if (texts.length > MAX_ADDRESSES) throw new RefusedError('address_forbidden');
  const addresses = texts.map((text) => {
    const ip = parseIp(text);
    if (ip === null || !env.policy.allowsAddress(ip)) throw new RefusedError('address_forbidden');
    return ip;
  });
  if (addresses.length === 0) {
    const codes = answers.map((answer) => (answer.ok ? 'ENODATA' : answer.code));
    // "no record of this type" says less than any other failure
    throw new NetworkError(codes.find((code) => code !== 'ENODATA') ?? 'ENODATA');
  }
  return addresses;
}

// Connects to one of the checked addresses; nothing is resolved again.
async function dialAny(env: ProbeEnv, addresses: readonly IpAddress[], port: number, deadline: Deadline): Promise<Socket> {
  const candidates = env.families.flatMap((family) => addresses.filter((ip) => ip.family === family)).slice(0, MAX_DIAL_ATTEMPTS);
  // the name has addresses, but none of the families this probe may use
  let first: unknown = new NetworkError('EAFNOSUPPORT');
  for (const [index, ip] of candidates.entries()) {
    const attempt = new AbortController();
    const left = candidates.length - index;
    // a silent address must leave time for the next one; the last one has everything that is left
    const stopTimer = left > 1 ? env.clock.startTimer(deadline.remainingMs / left, () => attempt.abort()) : () => undefined;
    const signal = AbortSignal.any([deadline.signal, attempt.signal]);
    try {
      const dialing = env.dialer.dial({ address: ip.text, family: ip.family, port, signal });
      return guardSocket(await raceSignal(dialing, signal, (late) => guardSocket(late).destroy()));
    } catch (error) {
      deadline.assertRunning();
      if (index === 0) first = attempt.signal.aborted ? new NetworkError('ETIMEDOUT') : error;
    } finally {
      stopTimer();
    }
  }
  throw first;
}

// Port policy, resolution, address policy, connection: the only way a checker gets a socket.
export async function connectGuarded(
  env: ProbeEnv,
  host: Host,
  port: number,
  deadline: Deadline,
  phases: MutablePhases,
): Promise<Socket> {
  deadline.assertRunning();
  if (!env.policy.allowsPort(port)) throw new RefusedError('port_forbidden', { port });
  const addresses = await resolveGuarded(env, host, deadline, phases);
  deadline.assertRunning();
  const startedAt = env.clock.monotonicMs();
  const socket = await dialAny(env, addresses, port, deadline);
  phases.tcp = env.clock.monotonicMs() - startedAt;
  return socket;
}

export interface TlsOptions {
  // the original host: SNI and the name in the certificate, never the address we connected to
  readonly host: Host;
  readonly minVersion: SecureVersion;
  readonly ciphers: string | null;
  // verify: refuse an untrusted chain or a foreign name. inspect: finish the handshake, the caller reports.
  readonly mode: 'verify' | 'inspect';
}

// Takes over `socket`: on failure it is destroyed.
export async function handshake(
  env: ProbeEnv,
  socket: Socket,
  options: TlsOptions,
  deadline: Deadline,
  phases: MutablePhases,
): Promise<TLSSocket> {
  const { host, mode } = options;
  const { trust } = env;
  const startedAt = env.clock.monotonicMs();
  const work = new Promise<TLSSocket>((resolve, reject) => {
    const tls = guardSocket(
      tlsConnect({
        socket,
        host: hostText(host),
        ...(host.kind === 'name' ? { servername: host.name } : {}),
        ALPNProtocols: ['http/1.1'],
        minVersion: options.minVersion,
        ...(options.ciphers === null ? {} : { ciphers: options.ciphers }),
        ...(trust.kind === 'custom' ? { ca: [...trust.ca] } : {}),
        // explicit: NODE_TLS_REJECT_UNAUTHORIZED must not decide
        rejectUnauthorized: mode === 'verify',
        checkServerIdentity: (_name: string, certificate: PeerCertificate) =>
          mode === 'verify' ? checkServerIdentity(hostText(host), certificate) : undefined,
      }),
    );
    tls.once('error', reject);
    tls.once('close', () => reject(new NetworkError('ECONNRESET')));
    tls.once('secureConnect', () => resolve(tls));
  });
  try {
    const tls = await raceSignal(work, deadline.signal, (late) => late.destroy());
    phases.tls = env.clock.monotonicMs() - startedAt;
    return tls;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
