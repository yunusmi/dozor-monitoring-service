// POST /checks/test runs a draft once from the API, i.e. from the cloud: everything it reaches is under a public-only NetworkPolicy of
// @dozor/checkers. SSRF protection, in the order a run meets it:
//  - an address is never taken from the text as typed: parseHost turns decimal, octal, hex and short IPv4 spellings and full-width
//    digits into the address they mean, and a host that is an IP literal is judged as an address;
//  - the policy refuses private, loopback, link-local, CGNAT (shared), multicast, unspecified (0.0.0.0/8, ::), reserved and cloud
//    metadata addresses, and IPv6 that embeds an IPv4 address (IPv4-mapped ::ffff:0:0/96, NAT64, 6to4, Teredo, ISATAP);
//  - names are resolved through configured PUBLIC resolvers, never the resolver of the API machine (it knows internal names, answers
//    split horizon and its timing tells which internal names exist), and Dozor's own addresses are refused (CLOUD_PROBE_ENV, T-203);
//  - a name is resolved ONCE, every answer is checked (one forbidden address refuses the whole name) and only a checked address is
//    dialled (the dialer refuses a second resolution and a peer that is not the address it dialled): no DNS rebinding;
//  - every redirect of an HTTP check goes through the same gate again (the checker), its headers are dropped on another origin;
//  - the data checkers (postgres, redis, rabbitmq) connect only to the address `guardedDial` approved.
// A refused internal address and a name that does not exist give the SAME answer (`NOT_FOUND`), byte for byte: `hideForbiddenNames`
// of the checkers for names, `toTestResponse` for the rest (an IP literal, a redirect to one, a data checker that was refused).
import {
  type Clock,
  createNetworkPolicy,
  type Dialer,
  type DnsServer,
  type DnsTransport,
  type NetworkPolicy,
  NetworkPolicy as Policy,
  nodeDialer,
  nodeDnsTransport,
  parseCidr,
  parseHost,
  parseIp,
  type ProbeEnv,
  runDnsCheck,
  runHttpCheck,
  runSslCheck,
  runTcpCheck,
  systemClock,
  toDnsConfig,
  toHttpConfig,
  toSslConfig,
  toTcpConfig,
  MAX_HEADER_CHARS,
  type DnsCheckResult,
  type HttpCheckResult,
  type SslCheckResult,
  type TcpCheckResult,
} from '@dozor/checkers/cloud';
import type { Dial } from '@dozor/checkers/data-shared';
import { runPostgres } from '@dozor/checkers/postgres';
import { runRabbit } from '@dozor/checkers/rabbitmq';
import { runRedis } from '@dozor/checkers/redis';
import type { z } from 'zod';
import type { TestCheckRequest, TestCheckResponse } from '@dozor/contracts/checks';
import type { Secret as Hidden } from '@dozor/crypto/redact';
import { type Detached, detached, FoundationError, type ProbeCaps } from '../../app/index.ts';
import { SECRET_IN_HEADER } from '../secrets/header-rule.ts';
import { TEST_RUN_LIMITS } from './gate.ts';

export type TestDraft = z.output<typeof TestCheckRequest>;

export type TestAnswer = z.output<typeof TestCheckResponse>;

/** What a probe of the API uses from the outside; tests put fakes in (module.ts `checksModule`). */
export interface ProbeTools {
  readonly dns: DnsTransport;
  readonly dialer: Dialer;
  readonly clock: Clock;
  readonly policy: NetworkPolicy;
  readonly families: readonly (4 | 6)[];
}

export const PROBE_TOOLS = Symbol('dozor.checks.probe-tools');

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The operator settings of everything the API reaches under the cloud policy (test runs, URL imports, channel tests), T-203:
 *  - CLOUD_PROBE_DENY_CIDRS: networks Dozor itself must never be asked to reach although they are public (its own public addresses,
 *    its load balancers, a NAT64 prefix of its network), comma separated CIDRs. REQUIRED when NODE_ENV=production (the API does
 *    not start without it); elsewhere empty.
 *  - CLOUD_PROBE_RESOLVERS: the public resolvers a name is resolved through (`ip`, `ip:port`, `[ipv6]:port`; bare IPv6 means
 *    port 53), comma separated, at most MAX_PROBE_RESOLVERS, tried in order. Each must be an address the cloud policy allows
 *    (public, outside CLOUD_PROBE_DENY_CIDRS): a resolver of Dozor's own network would answer its internal names. Unset or empty:
 *    DEFAULT_PROBE_RESOLVERS, never the resolver of the API machine.
 * A malformed value stops the start; the messages name the variable, never the value.
 */
export const CLOUD_PROBE_ENV = { denyCidrs: 'CLOUD_PROBE_DENY_CIDRS', resolvers: 'CLOUD_PROBE_RESOLVERS' } as const;

/** The public resolvers used when CLOUD_PROBE_RESOLVERS is not set: the operator of the default resolver of DNS checks (CLOUD_RULES.dns). */
export const DEFAULT_PROBE_RESOLVERS: readonly DnsServer[] = Object.freeze([
  { address: '1.1.1.1', port: 53 },
  { address: '1.0.0.1', port: 53 },
]);
export const MAX_PROBE_RESOLVERS = 4;
const MAX_DENY_CIDRS = 256;
const MAX_SETTING_CHARS = 16_384;

const listOf = (name: string, value: string | undefined, max: number): string[] => {
  if (value === undefined || value.trim() === '') return [];
  if (value.length > MAX_SETTING_CHARS) throw new FoundationError(`${name}: the value is too long`);
  const items = value.split(',').map((item) => item.trim());
  if (items.some((item) => item === '')) throw new FoundationError(`${name}: an empty item in the list`);
  if (items.length > max) throw new FoundationError(`${name}: more than ${String(max)} items`);
  return items;
};

const publicPolicy = (denyCidrs: readonly string[]): NetworkPolicy =>
  createNetworkPolicy({ addresses: { kind: 'public_only' }, denyCidrs: [...denyCidrs], ports: 'any' });

/** CLOUD_PROBE_DENY_CIDRS as a list the network policy accepts (production requirement: cloudProbeSettings). */
export function denyCidrsFrom(env: Env): readonly string[] {
  const name = CLOUD_PROBE_ENV.denyCidrs;
  const cidrs = listOf(name, env[name], MAX_DENY_CIDRS);
  if (cidrs.some((cidr) => parseCidr(cidr) === null)) throw new FoundationError(`${name}: not a CIDR (address/prefix)`);
  // A second line: the policy of the checkers parses the list again.
  try {
    publicPolicy(cidrs);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new FoundationError(`${name}: the network policy refuses this value`);
  }
  return Object.freeze([...new Set(cidrs)]);
}

const PORT = /^[0-9]{1,5}$/;

function resolverOf(name: string, text: string): DnsServer {
  const bracketed = /^\[([^\]]+)\](?::([^:]+))?$/.exec(text);
  const v4 = /^([^:]+):([^:]+)$/.exec(text);
  const [address, portText] = bracketed !== null ? [bracketed[1], bracketed[2]] : v4 !== null ? [v4[1], v4[2]] : [text, undefined];
  const ip = address === undefined ? null : parseIp(address);
  // `[1.2.3.4]` is not a spelling of an IPv4 address; a bare IPv6 address carries no port
  if (ip === null || (bracketed !== null && ip.family === 4)) throw new FoundationError(`${name}: not an IP address with an optional port`);
  if (portText === undefined) return { address: ip.text, port: 53 };
  const port = PORT.test(portText) ? Number(portText) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new FoundationError(`${name}: a port is 1-65535`);
  return { address: ip.text, port };
}

/** CLOUD_PROBE_RESOLVERS, each one judged by the cloud policy with `denyCidrs`; DEFAULT_PROBE_RESOLVERS when unset or empty. */
export function resolversFrom(env: Env, denyCidrs: readonly string[]): readonly DnsServer[] {
  const name = CLOUD_PROBE_ENV.resolvers;
  const items = listOf(name, env[name], MAX_PROBE_RESOLVERS);
  const policy = publicPolicy(denyCidrs);
  const servers = items.length === 0 ? DEFAULT_PROBE_RESOLVERS : items.map((item) => resolverOf(name, item));
  for (const server of servers) {
    const ip = parseIp(server.address);
    if (ip === null || !Policy.allowsAddress(policy, ip)) {
      throw new FoundationError(`${name}: a resolver must be a public address outside ${CLOUD_PROBE_ENV.denyCidrs} (not one of Dozor's own network)`);
    }
  }
  const unique = new Map(servers.map((server) => [`${server.address}|${String(server.port)}`, server] as const));
  return Object.freeze([...unique.values()]);
}

export interface CloudProbeSettings {
  readonly denyCidrs: readonly string[];
  readonly resolvers: readonly DnsServer[];
}

/** The settings of the environment; NODE_ENV=production without CLOUD_PROBE_DENY_CIDRS does not start (fail closed). */
export function cloudProbeSettings(env: Env): CloudProbeSettings {
  const denyCidrs = denyCidrsFrom(env);
  if (denyCidrs.length === 0 && env['NODE_ENV'] === 'production') {
    throw new FoundationError(
      `${CLOUD_PROBE_ENV.denyCidrs} is required in production: the public and load-balancer addresses of Dozor itself must be refused to test runs`,
    );
  }
  return { denyCidrs, resolvers: resolversFrom(env, denyCidrs) };
}

/**
 * Addresses Dozor itself must never be asked to reach although they are public: CLOUD_PROBE_DENY_CIDRS of the environment, read
 * once when the module loads (channel tests of alerting use it too).
 */
export const DENY_CIDRS: readonly string[] = denyCidrsFrom(process.env);

/** The cloud: public addresses only, any port, never `denyCidrs`. */
export function cloudPolicy(denyCidrs: readonly string[] = DENY_CIDRS): NetworkPolicy {
  return publicPolicy(denyCidrs);
}

/** Answers that end a query: another resolver would say the same, or the run is over. Anything else tries the next resolver. */
const FINAL_DNS_CODES: ReadonlySet<string> = new Set(['ENOTFOUND', 'ENODATA', 'ECANCELLED', 'EBADNAME']);

const codeOf = (error: Error): string | null => {
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : null;
};

const timedOut = (): Error => Object.assign(new Error('DNS query timed out'), { code: 'ETIMEOUT' });

/**
 * A DNS transport that never asks the resolver of the machine: a query that names no server (the addresses of a host to dial,
 * also after a redirect, and a resolver of a DNS check given by name) goes to `servers`, in order, within the time of the query;
 * the next one is asked only when one fails (timeout, refusal, SERVFAIL), never after a "no such name". A query that names its
 * server (a DNS check with a resolver address, already judged by the policy in the checker) goes to that server.
 */
export function publicResolverTransport(servers: readonly DnsServer[], direct: DnsTransport = nodeDnsTransport, now: () => number = () => performance.now()): DnsTransport {
  if (servers.length === 0 || servers.length > MAX_PROBE_RESOLVERS) throw new RangeError('a public resolver transport needs 1 to 4 resolvers');
  const list = Object.freeze(servers.map((server) => ({ address: server.address, port: server.port })));
  return {
    query: async (query) => {
      if (query.server !== null) return direct.query(query);
      const started = now();
      let last: Error = timedOut();
      for (const server of list) {
        const timeoutMs = Math.floor(query.timeoutMs - (now() - started));
        if (query.signal.aborted || !(timeoutMs >= 1)) break;
        try {
          return await direct.query({ ...query, server, timeoutMs });
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          const code = codeOf(error);
          if (query.signal.aborted || (code !== null && FINAL_DNS_CODES.has(code))) throw error;
          last = error;
        }
      }
      throw last;
    },
  };
}

/** What the API reaches the outside with: the public resolvers and the deny list of `env` (cloudProbeSettings). */
export function cloudProbeTools(env: Env = process.env): ProbeTools {
  const settings = cloudProbeSettings(env);
  return {
    dns: publicResolverTransport(settings.resolvers),
    dialer: nodeDialer,
    clock: systemClock,
    policy: cloudPolicy(settings.denyCidrs),
    families: [4, 6],
  };
}

/** The contract default of timeout_ms. */
export const TEST_DEFAULT_TIMEOUT_MS = 5000;
/**
 * The longest test a person may ask for. Q-87 (open, INTERIM value): 10 s. Through `testProbe` the run holds no transaction or
 * connection while it waits (T-202); the bound stays until Q-87 is answered.
 */
export const TEST_MAX_TIMEOUT_MS = 10_000;
/** What the contract lets the answer carry. */
const PREVIEW_CHARS = 4096;
const MiB = 1024 * 1024;

/**
 * Q-53 is OPEN for most of these (provisional, the same values the agent runs with, apps/agent/src/checks/rules.ts): redirects
 * followed up to 10 without a downgrade to http, 10 MiB of body, TLS 1.2 at least, latency to the headers. The default DNS resolver
 * of the cloud is a public one: the resolver of the API machine knows names of its own network.
 */
export const CLOUD_RULES = {
  tlsMinVersion: 'TLSv1.2',
  http: {
    rules: { statusForms: 'single_list_class', looseTextEquality: false, jsonPathWithoutEquals: 'exists', maxMsBound: 'inclusive' },
    redirects: { mode: 'follow', max: 10, allowDowngrade: false },
    body: { maxBytes: 10 * MiB, maxDecodedBytes: 10 * MiB, onExceeded: 'fail' },
    previewMaxChars: PREVIEW_CHARS,
    latencyEnds: 'headers',
    userAgent: 'Dozor-Test',
    maxHeaderChars: MAX_HEADER_CHARS,
    minTlsVersion: 'TLSv1.2',
    url: { via: 'cloud' },
  },
  ssl: { datesOf: 'leaf', failOn: ['self_signed', 'untrusted', 'host_mismatch', 'tls_version_old'], minTlsVersion: 'TLSv1.2' },
  dns: { defaultResolver: { kind: 'server', resolver: '1.1.1.1' }, cidrMatch: 'all', maxMsBound: 'inclusive' },
  redis: { noTraffic: 'ok', unlimitedMemory: 'ok', hitRateWindow: 'since_start' },
  rabbit: { policy: { queuesWithoutStats: 'ignore', emptyQueuesWithoutConsumers: 'ignore', brokerAlarm: 'fail' }, maxQueues: 499, maxResponseBytes: 2 * MiB },
} as const;

/** The answer for a refused internal address and for a name that does not exist alike. Nothing in it depends on which it was. */
export function notFoundAnswer(assertions: readonly string[]): TestAnswer {
  return {
    ok: false,
    status: null,
    latency_ms: null,
    phases: { dns: null, tcp: null, tls: null, ttfb: null },
    body_preview: null,
    assertions: assertions.map((name) => ({ name, ok: false })),
    error: 'ENOTFOUND',
  };
}

const NO_PHASES = { dns: null, tcp: null, tls: null, ttfb: null } as const;

const clip = (text: string, max: number): string => (text.length <= max ? text : text.slice(0, max));

/** The assertions an HTTP check states, by name; the same list whatever happened (see notFoundAnswer). */
export function httpAssertionNames(expect: { readonly json_path?: string | undefined; readonly max_ms?: number | undefined }): string[] {
  return ['status', ...(expect.json_path === undefined ? [] : ['json_path']), ...(expect.max_ms === undefined ? [] : ['max_ms'])];
}

/** Errors that say "this name or address cannot be reached here", which a refusal of the policy must look like. */
const NOT_FOUND_CODES: ReadonlySet<string> = new Set(['ENOTFOUND', 'ENODATA']);
const DATA_NOT_FOUND: ReadonlySet<string> = new Set(['dial_failed', 'network_denied', 'address_invalid']);

type CloudResult = HttpCheckResult | SslCheckResult | DnsCheckResult | TcpCheckResult;

/** Results of the cloud checkers as the contract answers them. `names`: the assertions of the check (for the not-found answer). */
export function toTestResponse(result: CloudResult, names: readonly string[]): TestAnswer {
  if (result.kind === 'cancelled') return { ok: false, status: null, latency_ms: null, phases: NO_PHASES, body_preview: null, assertions: [], error: 'cancelled' };
  if (result.kind === 'refused') {
    if (result.reason === 'address_forbidden' || result.reason === 'port_forbidden') return notFoundAnswer(names);
    return { ok: false, status: null, latency_ms: null, phases: NO_PHASES, body_preview: null, assertions: names.map((name) => ({ name, ok: false })), error: result.error.key };
  }
  if (result.kind === 'failed') {
    if (result.code !== null && NOT_FOUND_CODES.has(result.code)) return notFoundAnswer(names);
    return {
      ok: false,
      status: null,
      latency_ms: result.latencyMs,
      phases: result.phases,
      body_preview: null,
      assertions: names.map((name) => ({ name, ok: false })),
      error: clip(result.error.text ?? result.error.key, 1000),
    };
  }
  const error = result.error === null ? null : clip(result.error.text ?? result.error.key, 1000);
  switch (result.kind) {
    case 'response':
      return {
        ok: result.ok,
        status: result.status,
        latency_ms: result.latencyMs,
        phases: result.phases,
        body_preview: result.body.preview === '' ? null : clip(result.body.preview, PREVIEW_CHARS),
        assertions: result.conditions.map((c) => ({ name: c.kind, ok: c.ok === true })),
        error,
      };
    case 'certificate':
      return {
        ok: result.ok,
        status: null,
        latency_ms: result.latencyMs,
        phases: result.phases,
        body_preview: null,
        assertions: [
          { name: 'trusted', ok: result.trusted },
          { name: 'host_matches', ok: result.hostMatches },
          { name: `days_left ${result.daysLeft === null ? 'unknown' : String(result.daysLeft)}`, ok: result.level === 'ok' },
        ],
        error,
      };
    case 'answer':
      return {
        ok: result.ok,
        status: null,
        latency_ms: result.latencyMs,
        phases: result.phases,
        body_preview: result.answers.length === 0 ? null : clip(result.answers.join('\n'), PREVIEW_CHARS),
        assertions: result.conditions.map((c) => ({ name: c.kind, ok: c.ok })),
        error,
      };
    case 'connected':
      return {
        ok: result.ok,
        status: null,
        latency_ms: result.latencyMs,
        phases: result.phases,
        body_preview: null,
        assertions: result.banner === null ? [] : [{ name: 'banner', ok: result.banner.ok }],
        error,
      };
  }
}

/** A result of a data checker (postgres, redis, rabbitmq). */
export function dataToTestResponse(result: { readonly ok: boolean; readonly latency_ms: number; readonly error: { readonly code: string } | null }): TestAnswer {
  if (result.error !== null && DATA_NOT_FOUND.has(result.error.code)) return notFoundAnswer([]);
  return { ok: result.ok, status: null, latency_ms: result.latency_ms, phases: NO_PHASES, body_preview: null, assertions: [], error: result.error?.code ?? null };
}

class Unreachable extends Error {
  constructor() {
    super('unreachable');
  }
}

/**
 * The address a data checker may connect to: the host parsed as a run understands it, resolved ONCE through the DNS of the probe,
 * every answer checked against the policy. Forbidden and not found are one and the same refusal (`dial_failed` of the checker).
 */
export async function guardedAddress(tools: ProbeTools, host: string, port: number, timeoutMs: number, signal: AbortSignal): Promise<string> {
  if (!Policy.allowsPort(tools.policy, port)) throw new Unreachable();
  const parsed = parseHost(host.replace(/^\[(.*)\]$/, '$1'));
  if (parsed === null) throw new Unreachable();
  if (parsed.kind === 'ip') {
    if (!Policy.allowsAddress(tools.policy, parsed.ip)) throw new Unreachable();
    return parsed.ip.text;
  }
  const texts: string[] = [];
  for (const family of tools.families) {
    try {
      texts.push(...(await tools.dns.query({ name: parsed.name, type: family === 4 ? 'A' : 'AAAA', server: null, timeoutMs, signal })));
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      // no record of this family (or none at all): the other family may still answer
    }
  }
  if (texts.length === 0 || texts.length > 64) throw new Unreachable();
  const addresses = texts.map((text) => parseIp(text));
  const first = addresses[0];
  if (first === undefined || addresses.some((ip) => ip === null || !Policy.allowsAddress(tools.policy, ip))) throw new Unreachable();
  if (first === null) throw new Unreachable();
  return first.text;
}

export function guardedDial(tools: ProbeTools, timeoutMs: number): Dial {
  return async (target, signal) => ({ ok: true, address: await guardedAddress(tools, target.host, target.port, timeoutMs, signal) });
}

export function probeEnv(tools: ProbeTools): ProbeEnv {
  return { clock: tools.clock, dns: tools.dns, dialer: tools.dialer, policy: tools.policy, families: tools.families, hideForbiddenNames: true, trust: { kind: 'system' } };
}

/** A draft as POST /checks/test sends it, with the base URL and the secret values of the environment of the run already read. */
export interface Run {
  readonly draft: TestDraft;
  readonly baseUrl: string | null;
  readonly timeoutMs: number;
  readonly secrets: ReadonlyMap<string, Hidden<string>>;
  readonly signal?: AbortSignal;
}

const KINDS_FROM_THE_CLOUD = ['http', 'ssl', 'dns', 'tcp', 'postgres', 'redis', 'rabbitmq'] as const;
export const runsFromTheCloud = (kind: string): boolean => (KINDS_FROM_THE_CLOUD as readonly string[]).includes(kind);

const secretOf = (run: Run, ref: { readonly secret: string } | undefined): string | undefined => (ref === undefined ? undefined : run.secrets.get(ref.secret)?.expose());

/** Runs the draft. Never throws for anything the target does; the kinds outside KINDS_FROM_THE_CLOUD answer `unsupported`. */
export async function runTest(tools: ProbeTools, run: Run): Promise<TestAnswer> {
  const env = probeEnv(tools);
  const { draft, signal } = run;
  const data = { ...(signal === undefined ? {} : { signal }), clock: { now: () => tools.clock.epochMs() }, dial: guardedDial(tools, run.timeoutMs), timeoutMs: run.timeoutMs, tlsMinVersion: CLOUD_RULES.tlsMinVersion };
  switch (draft.kind) {
    case 'http': {
      const names = httpAssertionNames(draft.config.expect);
      if (run.baseUrl === null) return notFoundAnswer(names);
      // A reference without a value was refused before the run (secrets.ts valuesForRun).
      const checkConfig = toHttpConfig(draft.config, run.baseUrl, (name) => run.secrets.get(name)?.expose() ?? '', SECRET_IN_HEADER);
      return toTestResponse(await runHttpCheck(env, checkConfig, { ...CLOUD_RULES.http, timeoutMs: run.timeoutMs, signal }), names);
    }
    case 'ssl':
      return toTestResponse(await runSslCheck(env, toSslConfig(draft.config), { ...CLOUD_RULES.ssl, timeoutMs: run.timeoutMs, signal }), []);
    case 'dns':
      return toTestResponse(await runDnsCheck(env, toDnsConfig(draft.config), { ...CLOUD_RULES.dns, timeoutMs: run.timeoutMs, signal }), []);
    case 'tcp':
      return toTestResponse(await runTcpCheck(env, toTcpConfig(draft.config), { timeoutMs: run.timeoutMs, signal }), []);
    case 'postgres':
      return dataToTestResponse(await runPostgres(draft.config, { password: secretOf(run, draft.config.password), ca: secretOf(run, draft.config.ca) }, data));
    case 'redis':
      return dataToTestResponse(
        await runRedis(draft.config, { password: secretOf(run, draft.config.password), ca: secretOf(run, draft.config.ca) }, { ...data, policy: CLOUD_RULES.redis, state: null }),
      );
    case 'rabbitmq':
      return dataToTestResponse(
        await runRabbit(
          draft.config,
          { auth: secretOf(run, draft.config.auth), ca: secretOf(run, draft.config.ca) },
          {
            ...data,
            policy: CLOUD_RULES.rabbit.policy,
            limits: { maxQueues: CLOUD_RULES.rabbit.maxQueues, maxResponseBytes: CLOUD_RULES.rabbit.maxResponseBytes, maxStateGapMs: run.timeoutMs * 2 },
            state: null,
          },
        ),
      );
    default:
      return { ok: false, status: null, latency_ms: null, phases: NO_PHASES, body_preview: null, assertions: [], error: 'unsupported' };
  }
}

/** What the caps of a test run add to its own time-out before they abort a run that did not end by itself. */
export const TEST_CAPS_GRACE_MS = 2_000;

/**
 * The caps of test runs outside the transaction of their request (app/probe-steps.ts, T-202): the numbers of gate.ts (1 per caller,
 * 2 per process) and a cap per company, so that the callers of one company cannot take every slot of the process. Q-87 (open):
 * `perCompany: 1` is an INTERIM value, like the 10 s of TEST_MAX_TIMEOUT_MS.
 */
export const TEST_PROBE_CAPS: ProbeCaps = Object.freeze({
  name: 'checks.test',
  perProcess: TEST_RUN_LIMITS.perProcess,
  perCompany: 1,
  perCaller: TEST_RUN_LIMITS.perCaller,
  timeoutMs: TEST_MAX_TIMEOUT_MS + TEST_CAPS_GRACE_MS,
});

/** The answer of a run the caps had to stop (it did not end by its own time-out). */
export function timedOutAnswer(): TestAnswer {
  return { ok: false, status: null, latency_ms: null, phases: NO_PHASES, body_preview: null, assertions: [], error: 'timeout' };
}

/**
 * The run of POST /checks/test outside the transaction of its request: the handler returns this as its answer, after its audit entry
 * (a run that sends secrets): the pipeline commits that entry, then runs the probe with no transaction or connection held. Nothing is
 * written afterwards (a draft has no row), so it settles without a transaction.
 */
export function testProbe(tools: ProbeTools, run: Omit<Run, 'signal'>): Detached {
  if (!Number.isSafeInteger(run.timeoutMs) || run.timeoutMs < 1 || run.timeoutMs > TEST_MAX_TIMEOUT_MS) throw new RangeError('timeoutMs of a test run is out of range');
  return detached<TestAnswer>({
    caps: { ...TEST_PROBE_CAPS, timeoutMs: run.timeoutMs + TEST_CAPS_GRACE_MS },
    probe: (signal) => runTest(tools, { ...run, signal }),
    settle: { kind: 'none', run: (end) => (end.kind === 'done' ? end.value : timedOutAnswer()) },
  });
}
