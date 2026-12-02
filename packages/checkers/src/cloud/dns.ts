import type { CheckError, HttpRules, Issue } from '@dozor/core/checks';
import { Deadline, isTimeout, raceSignal } from './clock.ts';
import { assertEnv, emptyPhases, resolveGuarded, roundPhases } from './connect.ts';
import { DNS_RECORD_TYPES, type DnsRecordType, type DnsServer } from './dns-transport.ts';
import { NetworkError, RefusedError, configRefusal, outcomeOf, refusal } from './errors.ts';
import { type Host, parseHost } from './host.ts';
import { cidrContains, parseCidr, parseIp } from './ip.ts';
import { NetworkPolicy, isPort } from './policy.ts';
import { cleanText } from './redact.ts';
import type { Cancelled, Failure, Phases, ProbeEnv, Refusal } from './types.ts';

// checks.config of kind=dns.
export interface DnsCheckConfig {
  readonly name: string;
  readonly type: DnsRecordType;
  // an address or a name, optionally with a port: 1.1.1.1, 1.1.1.1:5353, [2606:4700:4700::1111]:53, dns.example.org
  readonly resolver?: string | undefined;
  // only for A and AAAA
  readonly expect_cidr?: string | undefined;
  // absent: any time is fine
  readonly max_ms?: number | undefined;
}

// Open product questions, no defaults.
export interface DnsCheckOptions {
  readonly timeoutMs: number;
  // Who is asked when the check names no resolver. A server is under the policy like any other; `machine` shows the
  // customer what the resolver of this machine knows, so it is meant for the agent.
  readonly defaultResolver: { readonly kind: 'server'; readonly resolver: string } | { readonly kind: 'machine' };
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

export function validateDnsCheck(config: DnsCheckConfig, options: DnsCheckOptions): readonly Issue[] {
  const issues: Issue[] = [];
  const invalid = (what: string): void => void issues.push({ key: `checks.config.${what}_invalid`, params: {} });
  const { expect_cidr: cidrText, max_ms: maxMs, type } = config;
  if (parseHost(config.name)?.kind !== 'name') invalid('name');
  if (!DNS_RECORD_TYPES.includes(type)) invalid('type');
  if (config.resolver !== undefined && parseResolver(config.resolver) === null) invalid('resolver');
  if (cidrText !== undefined) {
    const cidr = parseCidr(cidrText);
    if (cidr === null || cidr.family !== (type === 'A' ? 4 : type === 'AAAA' ? 6 : null)) invalid('expect_cidr');
  }
  if (maxMs !== undefined && (!Number.isInteger(maxMs) || maxMs <= 0)) invalid('max_ms');
  if (!isTimeout(options.timeoutMs)) invalid('timeout');
  if (options.cidrMatch !== 'all' && options.cidrMatch !== 'any') invalid('cidr_match');
  if (options.maxMsBound !== 'inclusive' && options.maxMsBound !== 'strict') invalid('max_ms_bound');
  const { defaultResolver } = options;
  if (defaultResolver.kind !== 'machine' && (defaultResolver.kind !== 'server' || parseResolver(defaultResolver.resolver) === null)) {
    invalid('default_resolver');
  }
  return issues;
}

async function serverOf(env: ProbeEnv, resolver: ResolverAddress, deadline: Deadline): Promise<DnsServer> {
  if (!NetworkPolicy.allowsPort(env.policy, resolver.port)) throw new RefusedError('port_forbidden', { port: resolver.port });
  const allowed = await resolveGuarded(env, resolver.host, deadline, emptyPhases());
  const address = env.families.flatMap((family) => allowed.filter((ip) => ip.family === family))[0];
  if (address === undefined) throw new NetworkError('EAFNOSUPPORT');
  return { address: address.text, port: resolver.port };
}

export async function runDnsCheck(env: ProbeEnv, config: DnsCheckConfig, options: DnsCheckOptions): Promise<DnsCheckResult> {
  assertEnv(env);
  const name = parseHost(config.name);
  const { expect_cidr: cidrText, max_ms: maxMs, type } = config;
  if (name?.kind !== 'name') return refusal(new RefusedError('host_invalid'));
  const given = config.resolver ?? (options.defaultResolver.kind === 'server' ? options.defaultResolver.resolver : null);
  const resolver = given === null ? null : parseResolver(given);
  if (given !== null && resolver === null) return refusal(new RefusedError('host_invalid'));
  const issues = validateDnsCheck(config, options);
  if (issues.length > 0) return refusal(configRefusal(issues));
  const cidr = cidrText === undefined ? null : parseCidr(cidrText);

  const phases = emptyPhases();
  const deadline = new Deadline(env.clock, options.timeoutMs, options.signal);
  try {
    deadline.assertRunning();
    const server = resolver === null ? null : await serverOf(env, resolver, deadline);

    deadline.assertRunning();
    const startedAt = env.clock.monotonicMs();
    const timeoutMs = Math.max(1, Math.ceil(deadline.remainingMs));
    const query = env.dns.query({
      name: name.name,
      type,
      server,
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
    if (maxMs !== undefined) {
      const ok = options.maxMsBound === 'inclusive' ? latencyMs <= maxMs : latencyMs < maxMs;
      conditions.push({ kind: 'max_ms', ok });
      if (!ok) error ??= { key: 'checks.dns.too_slow', text: null, params: { elapsedMs: latencyMs, maxMs } };
    }
    return { kind: 'answer', ok: conditions.every((c) => c.ok), error, conditions, latencyMs, phases: roundPhases(phases), answers: shown, answersTotal: answers.length };
  } catch (error) {
    return outcomeOf(error, deadline, options.timeoutMs, roundPhases(phases));
  } finally {
    deadline.dispose();
  }
}
