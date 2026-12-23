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
//  - the data checkers (postgres, redis, rabbitmq) connect only to the address `guardedDial` approved, the infrastructure checkers
//    (kafka, k8s, node) only to the address `guardedApprove` approved, also for every broker a Kafka cluster advertises (T-384).
// A refused internal address and a name that does not exist give the SAME answer (`NOT_FOUND`), byte for byte: `hideForbiddenNames`
// of the checkers for names, `toTestResponse` for the rest (an IP literal, a redirect to one, a data checker that was refused).
import {
  type Clock,
  type CloudProbeSettings,
  CloudProbeSettingsError,
  cloudPolicySpec,
  cloudProbeSettings as sharedSettings,
  createNetworkPolicy,
  denyCidrsFrom as sharedDenyCidrs,
  publicResolverTransport,
  resolversFrom as sharedResolvers,
  type Dialer,
  type DnsServer,
  type DnsTransport,
  type NetworkPolicy,
  NetworkPolicy as Policy,
  nodeDialer,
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
import { type K8sRules, runK8s } from '@dozor/checkers/k8s';
import { type KafkaRules, runKafka } from '@dozor/checkers/kafka';
import { type ApproveAddress, type CheckRun, type NodeRules, type OutcomeRules, runNode } from '@dozor/checkers/node';
import { runPostgres } from '@dozor/checkers/postgres';
import { runRabbit } from '@dozor/checkers/rabbitmq';
import { runRedis } from '@dozor/checkers/redis';
import type { z } from 'zod';
import type { TestCheckRequest, TestCheckResponse } from '@dozor/contracts/checks';
import type { Secret as Hidden } from '@dozor/crypto/redact';
import { type Detached, detached, FoundationError, type ProbeCaps } from '../../app/index.ts';
import type { AgentTestRequest } from '../agents/check-test.ts';
import type { AgentCommands, TestCommandOutcome } from '../agents/commands.ts';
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
 * The operator settings of everything the API reaches under the cloud policy (test runs, URL imports, channel tests, the domains
 * verifier): CLOUD_PROBE_DENY_CIDRS (required when NODE_ENV=production) and CLOUD_PROBE_RESOLVERS. One implementation, shared with
 * the worker: @dozor/checkers/cloud public-resolvers.ts (T-203, T-355), which documents both. Here its errors become the
 * FoundationError of the API start; the messages name the variable, never the value.
 */
export { CLOUD_PROBE_ENV, type CloudProbeSettings, DEFAULT_PROBE_RESOLVERS, MAX_PROBE_RESOLVERS, publicResolverTransport } from '@dozor/checkers/cloud';

const started = <T>(read: () => T): T => {
  try {
    return read();
  } catch (error) {
    if (error instanceof CloudProbeSettingsError) throw new FoundationError(error.message);
    throw error;
  }
};

/** CLOUD_PROBE_DENY_CIDRS as a list the network policy accepts (production requirement: cloudProbeSettings). */
export const denyCidrsFrom = (env: Env): readonly string[] => started(() => sharedDenyCidrs(env));

/** CLOUD_PROBE_RESOLVERS, each one judged by the cloud policy with `denyCidrs`; DEFAULT_PROBE_RESOLVERS when unset or empty. */
export const resolversFrom = (env: Env, denyCidrs: readonly string[]): readonly DnsServer[] => started(() => sharedResolvers(env, denyCidrs));

/** The settings of the environment; NODE_ENV=production without CLOUD_PROBE_DENY_CIDRS does not start (fail closed). */
export const cloudProbeSettings = (env: Env): CloudProbeSettings => started(() => sharedSettings(env));

/**
 * Addresses Dozor itself must never be asked to reach although they are public: CLOUD_PROBE_DENY_CIDRS of the environment, read
 * once when the module loads.
 */
export const DENY_CIDRS: readonly string[] = denyCidrsFrom(process.env);

/** The cloud: public addresses only, any port, never `denyCidrs`. */
export function cloudPolicy(denyCidrs: readonly string[] = DENY_CIDRS): NetworkPolicy {
  return createNetworkPolicy(cloudPolicySpec(denyCidrs));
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

/**
 * Q-86 is OPEN: may the cloud send a credential without TLS? Interim: refuse, the rule of the worker (apps/worker/src/checks/rules.ts
 * CLEARTEXT_CREDENTIALS). A test runs from the cloud, so it follows it (T-384): cleartextCredentials below, and Kafka SASL PLAIN.
 */
export type CleartextRule = 'refuse' | 'allow';
// widened on purpose: the code is written for both answers
export const CLEARTEXT_CREDENTIALS = 'refuse' as CleartextRule;

/**
 * Q-59 is OPEN: the rule sets of the infrastructure checkers (T-384), the same provisional values the worker's cloud runner uses
 * (apps/worker/src/checks/rules.ts OUTCOME_RULES, KAFKA_RULES, K8S_RULES, NODE_RULES), so that a test judges as the saved check will;
 * checks.test.ts pins them to the worker's. Kafka SASL without TLS follows CLEARTEXT_CREDENTIALS (PLAIN) and is never allowed for
 * SCRAM, as in the worker; cleartextCredentials refuses such a draft before it runs, the checker would refuse it before it connects.
 */
const CLOUD_OUTCOMES: OutcomeRules = Object.freeze({
  denied: 'fail',
  partlyDenied: 'fail',
  addressRefused: 'no_data',
  partlyUnreachable: 'fail',
  overLimit: 'no_data',
  unsupported: 'no_data',
});

export const CLOUD_INFRA_RULES: { readonly kafka: KafkaRules; readonly k8s: K8sRules; readonly node: Omit<NodeRules, 'maxSampleAgeMs'> } = Object.freeze({
  kafka: Object.freeze({
    atThreshold: 'fails',
    underReplicated: 'warning',
    expiredOffsets: 'count',
    missingOffset: 'no_data',
    groupsWithoutOffsets: 'no_data',
    noGroups: 'fail',
    allowPlainWithoutTls: CLEARTEXT_CREDENTIALS === 'allow',
    allowScramWithoutTls: false,
    outcomes: CLOUD_OUTCOMES,
  }),
  k8s: Object.freeze({
    readyScope: 'each',
    restartScope: 'pod',
    restartsAtLimit: 'passes',
    withoutDeployments: 'pods',
    scaledToZero: 'ok',
    nothingSelected: 'fail',
    deploymentSelector: null,
    failedPods: 'ignore',
    succeededPods: 'ignore',
    terminatingPods: 'ignore',
    ephemeralContainers: 'ignore',
    outcomes: CLOUD_OUTCOMES,
  }),
  node: Object.freeze({
    ignoredFsTypes: Object.freeze(['tmpfs', 'devtmpfs', 'overlay', 'squashfs', 'ramfs', 'autofs', 'proc', 'sysfs', 'cgroup', 'cgroup2', 'nsfs', 'fuse.lxcfs', 'iso9660']),
    cpuIdleModes: Object.freeze(['idle', 'iowait']),
    cpuStepBackS: 1,
    // A test is a first run: there is no earlier sample to take the CPU from, so it is judged without the CPU (as the worker's first run).
    withoutPreviousSample: 'skip_cpu',
    outcomes: CLOUD_OUTCOMES,
  }),
});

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

/** Codes of the infrastructure checkers that mean "this address cannot be reached here": a refusal of the policy must look like them. */
const INFRA_NOT_FOUND: ReadonlySet<string> = new Set(['address_refused', 'address_unavailable']);
/** What the contract lets the answer carry: 50 assertions of 200 characters. */
const MAX_ASSERTIONS = 50;
const ASSERTION_CHARS = 200;

/**
 * A run of an infrastructure checker (kafka, k8s, node). Only codes and the fixed names of the conditions leave it: never the params
 * of an error or a condition, never the payload (it is data of the customer and the checker's texts, never needed by a test).
 * `ok` is the outcome of the run; a condition that could not be judged (no_data) is not `ok` either.
 */
export function infraToTestResponse(run: Pick<CheckRun<unknown>, 'outcome' | 'latencyMs' | 'error' | 'conditions'>): TestAnswer {
  if (run.error !== null && INFRA_NOT_FOUND.has(run.error.code)) return notFoundAnswer([]);
  return {
    ok: run.outcome === 'ok',
    status: null,
    latency_ms: run.latencyMs,
    phases: NO_PHASES,
    body_preview: null,
    assertions: run.conditions.slice(0, MAX_ASSERTIONS).map((c) => ({ name: clip(c.name, ASSERTION_CHARS), ok: c.level === 'ok' })),
    error: run.error?.code ?? null,
  };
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

/**
 * The address an infrastructure checker may connect to (guardedAddress). A refusal is a rejection, never null: a forbidden address and
 * a name that does not exist are the same `address_unavailable` of the checker (null would be `address_refused`, which tells them apart).
 */
export function guardedApprove(tools: ProbeTools, timeoutMs: number): ApproveAddress {
  return (target, signal) => guardedAddress(tools, target.host, target.port, timeoutMs, signal);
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

/** The worker runs every one of these from the cloud (apps/worker/src/checks/execute.ts), so a test of each runs from the cloud too. */
const KINDS_FROM_THE_CLOUD = ['http', 'ssl', 'dns', 'tcp', 'postgres', 'redis', 'rabbitmq', 'kafka', 'k8s', 'node'] as const;
export const runsFromTheCloud = (kind: string): boolean => (KINDS_FROM_THE_CLOUD as readonly string[]).includes(kind);

const secretOf = (run: Run, ref: { readonly secret: string } | undefined): string | undefined => (ref === undefined ? undefined : run.secrets.get(ref.secret)?.expose());
/**
 * kafka, k8s, node take null exactly when the config names no secret. A reference without a value was refused before the run
 * (secrets.ts valuesForRun); were it not, the empty value is refused by the checker, never sent.
 */
const secretOrNull = (run: Run, ref: { readonly secret: string } | undefined): string | null => (ref === undefined ? null : (secretOf(run, ref) ?? ''));

const missingSecret = (): TestAnswer => ({ ok: false, status: null, latency_ms: null, phases: NO_PHASES, body_preview: null, assertions: [], error: 'secret_missing' });

/** The field of a config whose secret would travel unencrypted. */
export type CleartextField = 'password' | 'auth' | 'headers';

const configField = (config: unknown, name: string): unknown =>
  typeof config === 'object' && config !== null && !Array.isArray(config) ? Reflect.get(config, name) : undefined;
// Fail closed: only an explicit `true` TLS flag or an https:// address counts as encrypted. A missing, unknown or malformed value
// counts as cleartext.
const encrypted = (flag: unknown): boolean => flag === true;
const httpsUrl = (url: unknown): boolean => typeof url === 'string' && url.toLowerCase().startsWith('https://');

/**
 * The field whose secret a run of this config would send over the internet in clear text, or null. The SAME rule as the worker's
 * cleartextCredentials (apps/worker/src/checks/cleartext.ts), mirrored because an app does not import another; checks.test.ts pins
 * both to the same answers. `config`: the contract-parsed config.
 */
export function cleartextCredentials(kind: string, config: unknown, baseUrl: string | null): CleartextField | null {
  switch (kind) {
    case 'postgres':
      // the password is required; without ssl the login exchange (cleartext or md5 by the server's choice) is in the open
      return encrypted(configField(config, 'ssl')) ? null : 'password';
    case 'redis':
      return configField(config, 'password') !== undefined && !encrypted(configField(config, 'tls')) ? 'password' : null;
    case 'rabbitmq':
      // the management API takes HTTP basic auth: unless https://, the login is in every request
      return configField(config, 'auth') !== undefined && !httpsUrl(configField(config, 'mgmt_url')) ? 'auth' : null;
    case 'kafka':
      return configField(config, 'sasl') !== undefined && !encrypted(configField(config, 'tls')) ? 'auth' : null;
    case 'http': {
      const headers = configField(config, 'headers');
      const sendsSecret = Array.isArray(headers) && headers.some((header: unknown) => typeof header === 'object' && header !== null && 'secret' in header);
      // a missing base address is not known to be https: refused too
      return sendsSecret && !httpsUrl(baseUrl) ? 'headers' : null;
    }
    default:
      // ssl, dns, tcp: no credential; k8s: https only; node: a CA is not a secret on the wire; heartbeat: nothing is reached
      return null;
  }
}

/**
 * The answer of a run refused because it would send `field` in clear text: the code and text of the worker's result
 * (`cleartext_credentials (field=password)`). Nothing in it depends on the network or on the value of the secret.
 */
export function cleartextAnswer(field: CleartextField): TestAnswer {
  return { ok: false, status: null, latency_ms: null, phases: NO_PHASES, body_preview: null, assertions: [], error: `cleartext_credentials (field=${field})` };
}

/** The refusal of a draft that would send a credential in clear text under CLEARTEXT_CREDENTIALS, or null when it may run. */
export function refusedAsCleartext(draft: TestDraft, baseUrl: string | null): TestAnswer | null {
  if (CLEARTEXT_CREDENTIALS !== 'refuse') return null;
  const field = cleartextCredentials(draft.kind, draft.config, baseUrl);
  return field === null ? null : cleartextAnswer(field);
}

/**
 * Runs the draft. Never throws for anything the target does; the kinds outside KINDS_FROM_THE_CLOUD (a heartbeat: nothing is reached)
 * answer `unsupported`.
 */
export async function runTest(tools: ProbeTools, run: Run): Promise<TestAnswer> {
  const { draft, signal } = run;
  // Q-86: before anything is resolved or dialled (the controller refuses it already before the secrets are read; this is the second wall).
  const cleartext = refusedAsCleartext(draft, run.baseUrl);
  if (cleartext !== null) return cleartext;
  const env = probeEnv(tools);
  const data = { ...(signal === undefined ? {} : { signal }), clock: { now: () => tools.clock.epochMs() }, dial: guardedDial(tools, run.timeoutMs), timeoutMs: run.timeoutMs, tlsMinVersion: CLOUD_RULES.tlsMinVersion };
  const infra = { ...(signal === undefined ? {} : { signal }), approve: guardedApprove(tools, run.timeoutMs), timeoutMs: run.timeoutMs };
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
    case 'kafka':
      return infraToTestResponse(
        await runKafka(draft.config, {
          ...infra,
          auth: secretOrNull(run, draft.config.auth),
          ca: secretOrNull(run, draft.config.ca),
          rules: CLOUD_INFRA_RULES.kafka,
        }),
      );
    case 'k8s': {
      const token = secretOf(run, draft.config.token);
      if (token === undefined || token === '') return missingSecret();
      return infraToTestResponse(
        await runK8s(draft.config, { ...infra, token, ca: secretOrNull(run, draft.config.ca), nowMs: tools.clock.epochMs(), previous: null, rules: CLOUD_INFRA_RULES.k8s }),
      );
    }
    case 'node':
      return infraToTestResponse(
        await runNode(draft.config, {
          ...infra,
          ca: secretOrNull(run, draft.config.ca),
          nowMs: tools.clock.epochMs(),
          previous: null,
          // The age of a previous CPU sample: a test has none, the bound only has to be valid (as rabbitmq's maxStateGapMs above).
          rules: { ...CLOUD_INFRA_RULES.node, maxSampleAgeMs: run.timeoutMs * 2 },
        }),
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
 * A test through an agent (T-410): what is asked of AgentCommands.test (agents/commands.ts). The draft goes with the names of its
 * secrets only; the agent uses the values it holds already, otherwise it answers `secret_missing`.
 */
export interface AgentTestRun {
  readonly orgId: string;
  readonly agentId: string;
  readonly request: AgentTestRequest;
}

/** The part of AgentCommands a test uses. */
export type AgentTestCommands = Pick<AgentCommands, 'test'>;

/** The answer of a test through an agent that is offline: nothing was sent. */
export function agentOfflineAnswer(): TestAnswer {
  return { ok: false, status: null, latency_ms: null, phases: NO_PHASES, body_preview: null, assertions: [], error: 'agent_offline' };
}

/**
 * What a test through an agent came to, as the contract answers it. The answer of the agent as it is; otherwise a code:
 * `agent_offline` (connected to no API process that could be asked: no broker, or the connection ended meanwhile), `timeout` (no
 * answer within the time-out and its grace: the agent did not answer, or no API process holds it), `busy` (the agent or its
 * connection runs as many tests as it may), `unsupported` (a draft the protocol or the agent cannot carry), `agent_error` (the API
 * process holding the agent failed before asking it).
 */
export function agentTestAnswer(outcome: TestCommandOutcome): TestAnswer {
  if (outcome.outcome === 'answer') return outcome.answer;
  const code = { unreachable: 'agent_offline', no_reply: 'timeout', timeout: 'timeout', busy: 'busy', invalid: 'unsupported', failed: 'agent_error' }[outcome.outcome];
  return { ok: false, status: null, latency_ms: null, phases: NO_PHASES, body_preview: null, assertions: [], error: code };
}

/**
 * A test through an agent in the steps of testProbe: no transaction or connection is held while the agent runs it. The caps of
 * TEST_PROBE_CAPS hold as for the cloud; the wait of AgentCommands (the time-out and AGENT_TEST_WAIT_GRACE_MS) ends before the caps
 * (TEST_CAPS_GRACE_MS) would.
 */
export function agentTestProbe(commands: AgentTestCommands, run: AgentTestRun): Detached {
  const { timeoutMs } = run.request;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > TEST_MAX_TIMEOUT_MS) throw new RangeError('timeoutMs of a test run is out of range');
  return detached<TestAnswer>({
    caps: { ...TEST_PROBE_CAPS, timeoutMs: timeoutMs + TEST_CAPS_GRACE_MS },
    probe: async (signal) => agentTestAnswer(await commands.test(run.orgId, run.agentId, run.request, signal)),
    settle: { kind: 'none', run: (end) => (end.kind === 'done' ? end.value : timedOutAnswer()) },
  });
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
