import type { CheckError, HttpRules } from '@dozor/core/checks';
import { Deadline, isTimeout, raceSignal } from './clock.ts';
import { assertEnv, emptyPhases, resolveGuarded, roundPhases } from './connect.ts';
import { DNS_RECORD_TYPES, type DnsRecordType } from './dns-transport.ts';
import { NetworkError, RefusedError, outcomeOf, refusal } from './errors.ts';
import { type Host, parseHost } from './host.ts';
import { cidrContains, parseCidr, parseIp } from './ip.ts';
import { isPort } from './policy.ts';
import { cleanText } from './redact.ts';
import type { Cancelled, Failure, Phases, ProbeEnv, Refusal } from './types.ts';

// checks.config of kind=dns.
export interface DnsCheckConfig {
  readonly name: string;
  readonly type: DnsRecordType;
  // an address or a name, optionally with a port: 1.1.1.1, 1.1.1.1:5353, [2606:4700:4700::1111]:53, dns.example.org
  readonly resolver: string;
  // only for A and AAAA
  readonly expect_cidr?: string | undefined;
  readonly max_ms: number;
}

// Open product questions, no defaults.
export interface DnsCheckOptions {
  readonly timeoutMs: number;
  // all: every answer is inside expect_cidr; any: at least one is
  readonly cidrMatch: 'all' | 'any';
  // inclusive: elapsed <= max_ms is fine; strict: elapsed < max_ms
  readonly maxMsBound: HttpRules['maxMsBound'];
  readonly signal?: AbortSignal | undefined;
}

export interface DnsCondition {
  readonly kind: 'expect_cidr' | 'max_ms';
  readonly ok: boolean;
}

export interface DnsAnswerResult {
  readonly kind: 'answer';
  readonly ok: boolean;
  readonly error: CheckError | null;
  readonly conditions: readonly DnsCondition[];
  // the query itself; resolving the resolver's own name is not counted
  readonly latencyMs: number;
  readonly phases: Phases;
  // customer data, sorted, at most MAX_SHOWN_ANSWERS
  readonly answers: readonly string[];
  readonly answersTotal: number;
}

export type DnsCheckResult = DnsAnswerResult | Failure | Refusal | Cancelled;

export const MAX_SHOWN_ANSWERS = 20;
const MAX_SHOWN_CHARS = 255;
const DNS_PORT = 53;

interface ResolverAddress {
  readonly host: Host;
  readonly port: number;
}

export function parseResolver(text: string): ResolverAddress | null {
  if (typeof text !== 'string') return null;
  const match = parseIp(text) !== null ? null : /^(.*):(\d{1,5})$/.exec(text);
  const hostPart = match?.[1] ?? text;
  // "::1:53" is an address without a port; a port needs brackets
  if (match !== null && hostPart.includes(':') && !hostPart.startsWith('[')) return null;
  const host = parseHost(hostPart);
  const port = match === null ? DNS_PORT : Number(match[2]);
  return host === null || !isPort(port) ? null : { host, port };
}

export async function runDnsCheck(env: ProbeEnv, config: DnsCheckConfig, options: DnsCheckOptions): Promise<DnsCheckResult> {
  assertEnv(env);
  const name = parseHost(config.name);
  const resolver = parseResolver(config.resolver);
  const { expect_cidr: cidrText, max_ms: maxMs, type } = config;
  const cidr = cidrText === undefined ? null : parseCidr(cidrText);
  if (name?.kind !== 'name' || resolver === null) return refusal(new RefusedError('host_invalid'));
  if (
    !DNS_RECORD_TYPES.includes(type) ||
    (cidrText !== undefined && (cidr === null || cidr.family !== (type === 'A' ? 4 : type === 'AAAA' ? 6 : null))) ||
    !Number.isInteger(maxMs) ||
    maxMs <= 0 ||
    !isTimeout(options.timeoutMs) ||
    (options.cidrMatch !== 'all' && options.cidrMatch !== 'any') ||
    (options.maxMsBound !== 'inclusive' && options.maxMsBound !== 'strict')
  ) {
    return refusal(new RefusedError('config_invalid'));
  }

  const phases = emptyPhases();
  const deadline = new Deadline(env.clock, options.timeoutMs, options.signal);
  try {
    deadline.assertRunning();
    if (!env.policy.allowsPort(resolver.port)) throw new RefusedError('port_forbidden', { port: resolver.port });
    const allowed = await resolveGuarded(env, resolver.host, deadline, emptyPhases());
    const server = env.families.flatMap((family) => allowed.filter((ip) => ip.family === family))[0];
    if (server === undefined) throw new NetworkError('EAFNOSUPPORT');

    deadline.assertRunning();
    const startedAt = env.clock.monotonicMs();
    const timeoutMs = Math.max(1, Math.ceil(deadline.remainingMs));
    const query = env.dns.query({
      name: name.name,
      type,
      server: { address: server.text, port: resolver.port },
      timeoutMs,
      signal: deadline.signal,
    });
    const answers = await raceSignal(query, deadline.signal);
    phases.dns = env.clock.monotonicMs() - startedAt;
    deadline.assertRunning();
    // an empty success is still "does not resolve"
    if (answers.length === 0) throw new NetworkError('ENODATA');

    const latencyMs = Math.round(phases.dns);
    const inside = (text: string): boolean => {
      const ip = parseIp(text);
      return ip !== null && cidr !== null && cidrContains(cidr, ip);
    };
    const shown = [...answers].sort().slice(0, MAX_SHOWN_ANSWERS).map((text) => cleanText(text, MAX_SHOWN_CHARS));
    const conditions: DnsCondition[] = [];
    let error: CheckError | null = null;
    if (cidr !== null) {
      const ok = options.cidrMatch === 'all' ? answers.every(inside) : answers.some(inside);
      conditions.push({ kind: 'expect_cidr', ok });
      if (!ok) error = { key: 'checks.dns.unexpected_answer', text: null, params: { expected: cidrText ?? null, actual: shown.join(', ').slice(0, MAX_SHOWN_CHARS) } };
    }
    const fastEnough = options.maxMsBound === 'inclusive' ? latencyMs <= maxMs : latencyMs < maxMs;
    conditions.push({ kind: 'max_ms', ok: fastEnough });
    if (!fastEnough) error ??= { key: 'checks.dns.too_slow', text: null, params: { elapsedMs: latencyMs, maxMs } };
    return { kind: 'answer', ok: conditions.every((c) => c.ok), error, conditions, latencyMs, phases: roundPhases(phases), answers: shown, answersTotal: answers.length };
  } catch (error) {
    // c-ares gave up by itself a little before the deadline: the same event for the user
    const gaveUp = error instanceof Error && 'code' in error && error.code === 'ETIMEOUT';
    const result = outcomeOf(gaveUp ? new NetworkError('ETIMEOUT') : error, deadline, options.timeoutMs, roundPhases(phases));
    if (result.kind === 'failed' && result.code === 'ETIMEOUT') {
      return { ...result, cause: 'timeout', code: null, error: { key: 'checks.net.timeout', text: `timeout ${options.timeoutMs} ms`, params: { timeoutMs: options.timeoutMs } } };
    }
    return result;
  } finally {
    deadline.dispose();
  }
}
