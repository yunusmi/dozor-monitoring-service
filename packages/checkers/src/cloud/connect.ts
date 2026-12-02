import type { Issue } from '@dozor/core/checks';
import { X509Certificate } from 'node:crypto';
import type { Socket } from 'node:net';
import { type PeerCertificate, type SecureVersion, type TLSSocket, checkServerIdentity, connect as tlsConnect } from 'node:tls';
import { type Deadline, raceSignal } from './clock.ts';
import { guardSocket } from './dialer.ts';
import { NetworkError, RefusedError, judgesTarget, networkCode } from './errors.ts';
import { type Host, hostText, parseHost } from './host.ts';
import { type IpAddress, parseIp } from './ip.ts';
import { NetworkPolicy } from './policy.ts';
import type { Phases, ProbeEnv } from './types.ts';

export type MutablePhases = { -readonly [K in keyof Phases]: Phases[K] };

export const emptyPhases = (): MutablePhases => ({ dns: null, tcp: null, tls: null, ttfb: null });

const round = (ms: number | null): number | null => (ms === null ? null : Math.round(ms));

export const roundPhases = (p: Phases): Phases => ({ dns: round(p.dns), tcp: round(p.tcp), tls: round(p.tls), ttfb: round(p.ttfb) });

// A wrong environment is a mistake of the program and must never turn into a weaker check.
export function assertEnv(env: ProbeEnv): void {
  if (!NetworkPolicy.isPolicy(env.policy)) throw new RangeError('policy: create it with createNetworkPolicy');
  if (env.families.length === 0 || env.families.some((family) => family !== 4 && family !== 6)) {
    throw new RangeError('families: 4 and 6 only');
  }
  if (typeof env.hideForbiddenNames !== 'boolean') throw new RangeError('hideForbiddenNames: true or false');
  const { trust } = env;
  if (trust.kind !== 'system' && (trust.kind !== 'custom' || trust.ca.length === 0)) throw new RangeError('trust: no authorities');
}

// Authorities come from the customer (a CA secret), so a broken one is a mistake of the configuration: OpenSSL would
// skip it silently and every certificate would look untrusted.
export function trustIssues(trust: ProbeEnv['trust']): readonly Issue[] {
  if (trust.kind === 'system') return [];
  const readable = trust.ca.every((bundle) => {
    const blocks = typeof bundle === 'string' ? (bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? []) : [];
    return (
      blocks.length > 0 &&
      blocks.every((block) => {
        try {
          return new X509Certificate(block).raw.length > 0;
        } catch (error) {
          if (error instanceof Error) return false; // OpenSSL could not read it, which is the answer
          throw error;
        }
      })
    );
  });
  return readable ? [] : [{ key: 'checks.config.ca_invalid', params: {} }];
}

const FAMILY_UNAVAILABLE = 'checks.config.address_family_unavailable';

function familyIssue(host: Host, families: readonly (4 | 6)[]): string | null {
  return host.kind === 'ip' && !families.includes(host.ip.family) ? FAMILY_UNAVAILABLE : null;
}

// For the moment a check is saved, when the families of the probes that will run it are known: an IPv6 address on probes
// with IPv4 only would never run. A name is not judged here, its addresses may change.
export function addressFamilyIssues(host: string, families: readonly (4 | 6)[]): readonly Issue[] {
  const parsed = parseHost(host);
  const issue = parsed === null ? null : familyIssue(parsed, families);
  return issue === null ? [] : [{ key: issue, params: {} }];
}

export const MAX_ADDRESSES = 64;
const MAX_DIAL_ATTEMPTS = 4;
// RFC 8305, "resolution delay": how long an answer of one family waits for the other one
const RESOLUTION_DELAY_MS = 50;

type FamilyAnswer = { readonly ok: true; readonly texts: readonly string[] } | { readonly ok: false; readonly code: string };

async function askFamily(env: ProbeEnv, name: string, family: 4 | 6, timeoutMs: number, signal: AbortSignal): Promise<FamilyAnswer> {
  try {
    const answer = env.dns.query({ name, type: family === 4 ? 'A' : 'AAAA', server: null, timeoutMs, signal });
    return { ok: true, texts: await raceSignal(answer, signal) };
  } catch (error) {
    const code = error instanceof Error ? networkCode(error) : null;
    if (code === null) throw error;
    return { ok: false, code };
  }
}

// Only the families that may be dialled are asked: a broken AAAA must not fail a check over IPv4. With two families
// the first useful answer waits a moment for the other, not until the deadline; what arrives later is never dialled.
async function askFamilies(env: ProbeEnv, name: string, deadline: Deadline): Promise<readonly FamilyAnswer[]> {
  const stop = new AbortController();
  const signal = AbortSignal.any([deadline.signal, stop.signal]);
  const timeoutMs = Math.max(1, Math.ceil(deadline.remainingMs));
  const answers: FamilyAnswer[] = [];
  let stopTimer = (): void => undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const families = [...new Set(env.families)];
      for (const family of families) {
        askFamily(env, name, family, timeoutMs, signal).then((answer) => {
          answers.push(answer);
          if (answers.length === families.length) resolve();
          else if (answer.ok && answer.texts.length > 0) stopTimer = env.clock.startTimer(RESOLUTION_DELAY_MS, resolve);
        }, reject);
      }
    });
    return [...answers];
  } finally {
    stopTimer();
    stop.abort();
  }
}

// Resolves a host and checks EVERY answer: one forbidden address refuses the whole name, otherwise a mixed answer
// would let an attacker retry until the forbidden one is picked. Only what is returned here is ever dialled.
export async function resolveGuarded(
  env: ProbeEnv,
  host: Host,
  deadline: Deadline,
  phases: MutablePhases,
): Promise<readonly IpAddress[]> {
  if (host.kind === 'ip') {
    if (!NetworkPolicy.allowsAddress(env.policy, host.ip)) throw new RefusedError('address_forbidden');
    // an address this probe cannot dial is a mistake of the configuration, not a fault of the probe or of the target
    const issue = familyIssue(host, env.families);
    if (issue !== null) throw new RefusedError('config_invalid', { issue });
    return [host.ip];
  }
  const startedAt = env.clock.monotonicMs();
  const answers = await askFamilies(env, host.name, deadline);
  phases.dns = env.clock.monotonicMs() - startedAt;
  const forbidden = (): Error => (env.hideForbiddenNames ? new NetworkError('ENOTFOUND') : new RefusedError('address_forbidden'));
  const texts = answers.flatMap((answer) => (answer.ok ? answer.texts : []));
  if (texts.length > MAX_ADDRESSES) throw forbidden();
  const addresses = texts.map((text) => {
    const ip = parseIp(text);
    if (ip === null || !NetworkPolicy.allowsAddress(env.policy, ip)) throw forbidden();
    return ip;
  });
  if (addresses.length === 0) {
    const codes = answers.map((answer) => (answer.ok ? 'ENODATA' : answer.code));
    // "no record of this type" says less than any other failure
    const code = codes.find((c) => c !== 'ENODATA') ?? 'ENODATA';
    throw new NetworkError(env.hideForbiddenNames && code === 'ENODATA' ? 'ENOTFOUND' : code);
  }
  return addresses;
}

// Connects to one of the checked addresses; nothing is resolved again.
async function dialAny(env: ProbeEnv, addresses: readonly IpAddress[], port: number, deadline: Deadline): Promise<Socket> {
  const candidates = env.families.flatMap((family) => addresses.filter((ip) => ip.family === family)).slice(0, MAX_DIAL_ATTEMPTS);
  // Which error is reported: the first one that says something about the target (a refusal, a reset, a timeout), and a
  // fault of the probe only when every attempt failed that way. A broken local IPv6 must not hide a target that is down
  // on IPv4. The name has addresses, but none of the families this probe may use: a fault of the probe.
  let reported: unknown = new NetworkError('EAFNOSUPPORT');
  let reportedJudges = false;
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
      const failure = attempt.signal.aborted ? new NetworkError('ETIMEDOUT') : error;
      const code = failure instanceof NetworkError ? failure.code : failure instanceof Error ? networkCode(failure) : null;
      const judges = judgesTarget(code);
      if (index === 0 || (judges && !reportedJudges)) {
        reported = failure;
        reportedJudges = judges;
      }
    } finally {
      stopTimer();
    }
  }
  throw reported;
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
  if (!NetworkPolicy.allowsPort(env.policy, port)) throw new RefusedError('port_forbidden', { port });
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

// Node calls this inside a socket event and itself throws on names it cannot parse: there an exception ends the process.
export function identityError(host: Host, certificate: PeerCertificate): Error | undefined {
  try {
    return checkServerIdentity(hostText(host), certificate);
  } catch (error) {
    return error instanceof Error ? error : new NetworkError('ERR_TLS_CERT_ALTNAME_INVALID');
  }
}

// The same event reads the certificate into an object before anybody can look at it; a certificate that cannot be read
// has no names and matches nothing.
export function guardCertificateReader(tls: Pick<TLSSocket, 'getPeerCertificate' | 'destroy'>): void {
  const read = tls.getPeerCertificate.bind(tls);
  const guarded = (detailed?: boolean): PeerCertificate => {
    try {
      return detailed === true ? read(true) : read(false);
    } catch (error) {
      tls.destroy(error instanceof Error ? error : new NetworkError('ERR_NO_CERTIFICATE'));
      return Object.create(null) as PeerCertificate;
    }
  };
  Object.defineProperty(tls, 'getPeerCertificate', { value: guarded });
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
        checkServerIdentity: (_name: string, certificate: PeerCertificate) => (mode === 'verify' ? identityError(host, certificate) : undefined),
      }),
    );
    guardCertificateReader(tls);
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
