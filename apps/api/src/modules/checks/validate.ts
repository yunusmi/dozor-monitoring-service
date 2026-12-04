// What a check must be to be saved beyond its contract: the rules of core and of the checkers for the moment a check is saved, so
// that nothing is stored that no run could ever perform. Every address is judged in the form the run will use: `host[:port]` by its
// own rule (T-024 round 3: parseHost of the checkers turns the decimal, octal, hex and short IPv4 spellings into the address they
// mean, then core decides), a URL by parseBaseUrl of core, an HTTP endpoint by validateHttpUrl of the checkers (base_url + path).
// Hosts are stored normalised (lower-case ASCII, the address an IPv4 spelling means): a run connects to exactly that value.
import { parseHost, validateHttpUrl } from '@dozor/checkers/cloud';
import { type CheckVia, isHostName, parseBaseUrl } from '@dozor/core/config';
import { type DstPolicy, type TimeoutBounds, validateHeartbeatConfig, validateTimeout } from '@dozor/core/checks';
import { CLOUD_REGIONS } from '@dozor/contracts/common';
import type { JsonObject } from '@dozor/database/models/core';
import { ApiError } from '../../app/index.ts';
import type { StoredEnv } from '../services/store.ts';

/**
 * Q-36 is OPEN (the relation of the timeout to the interval). Until it is answered: at least 1 ms and at most the whole interval, so
 * that two runs of one check never overlap. The contract bounds the timeout by 600 s on its own.
 */
export const TIMEOUT_BOUNDS: TimeoutBounds = { minMs: 1, maxIntervalFraction: 1 };

/** Q-35 is OPEN (the DST policy is not stored with a check). Used only to see that a schedule can fire at all, as the web does. */
export const HEARTBEAT_DST_FOR_VALIDATION: DstPolicy = { overlap: 'both', gap: 'shift' };

const CLOUD: ReadonlySet<string> = new Set(CLOUD_REGIONS);

/** Q-39: an address used by both kinds of locations is judged as a cloud one; agent rules only for a check that runs on agents only. */
export function viaOf(runFrom: readonly string[]): CheckVia {
  return runFrom.some((location) => CLOUD.has(location)) ? 'cloud' : 'agent';
}

export const agentIdsOf = (runFrom: readonly string[]): string[] =>
  runFrom.filter((location) => location.startsWith('agent:')).map((location) => location.slice('agent:'.length).toLowerCase());

const invalid = (field: string, message: string): ApiError => new ApiError('validation_failed', message, { field });

/**
 * A host as a run will use it, or the reason it is refused. An IP address (also spelled `2130706433`, `0177.0.0.1`, `0x7f.1`) only
 * through an agent (Q-39); `_` in a name only through an agent (Q-51). Which addresses may be reached is the policy's decision at
 * the moment of the run (private ranges, DNS rebinding), not this one.
 */
export function normaliseHost(host: string, via: CheckVia): { readonly ok: true; readonly host: string; readonly ip: 4 | 6 | null } | { readonly ok: false; readonly reason: 'invalid' | 'ip_literal' } {
  const parsed = parseHost(host);
  if (parsed === null) return { ok: false, reason: 'invalid' };
  if (parsed.kind === 'ip') return via === 'cloud' ? { ok: false, reason: 'ip_literal' } : { ok: true, host: parsed.ip.text, ip: parsed.ip.family };
  return isHostName(parsed.name, via === 'agent') ? { ok: true, host: parsed.name, ip: null } : { ok: false, reason: 'invalid' };
}

export function hostOrThrow(host: unknown, via: CheckVia, field: string): string {
  if (typeof host !== 'string') throw invalid(field, 'a host is required');
  const result = normaliseHost(host, via);
  if (result.ok) return result.host;
  throw invalid(field, result.reason === 'ip_literal' ? 'an IP address is only allowed for checks through an agent' : 'not a valid host name');
}

function urlOrThrow(url: unknown, via: CheckVia, field: string): void {
  if (typeof url !== 'string') throw invalid(field, 'a URL is required');
  const parsed = parseBaseUrl(url, { via, onboarding: false });
  if (!parsed.ok) throw invalid(field, `address: ${parsed.error.code}`);
}

function brokerOrThrow(broker: unknown, via: CheckVia, field: string): string {
  if (typeof broker !== 'string') throw invalid(field, 'a broker is host:port');
  const at = broker.lastIndexOf(':');
  const host = broker.slice(0, at).replace(/^\[(.*)\]$/, '$1');
  const port = broker.slice(at + 1);
  if (at <= 0 || !/^\d{1,5}$/.test(port)) throw invalid(field, 'a broker is host:port');
  const result = normaliseHost(host, via);
  if (!result.ok) throw invalid(field, result.reason === 'ip_literal' ? 'an IP address is only allowed for checks through an agent' : 'not a valid host name');
  return `${result.ip === 6 ? `[${result.host}]` : result.host}:${String(Number(port))}`;
}

/** The config with its hosts normalised; throws `validation_failed` with the field for an address no run may use. */
export function checkAddresses(kind: string, config: JsonObject, via: CheckVia): JsonObject {
  const base = 'body.config';
  switch (kind) {
    case 'ssl':
    case 'tcp':
    case 'postgres':
    case 'redis':
      return { ...config, host: hostOrThrow(config['host'], via, `${base}.host`) };
    case 'kafka': {
      const brokers = config['brokers'];
      if (!Array.isArray(brokers)) throw invalid(`${base}.brokers`, 'brokers are required');
      return { ...config, brokers: brokers.map((broker: unknown, index) => brokerOrThrow(broker, via, `${base}.brokers.${String(index)}`)) };
    }
    case 'rabbitmq':
      urlOrThrow(config['mgmt_url'], via, `${base}.mgmt_url`);
      return config;
    case 'k8s':
      urlOrThrow(config['api_url'], via, `${base}.api_url`);
      return config;
    case 'node':
      urlOrThrow(config['url'], via, `${base}.url`);
      return config;
    default:
      // http: the base URL of each environment with the path (checkHttpEndpoints); dns: a name by its contract, the resolver by the
      // policy of the run; heartbeat: nothing is reached.
      return config;
  }
}

/**
 * An HTTP check: `base_url` of every environment it runs in + `path`, as the run joins them. An environment without an address
 * runs nothing there (the result says so); an address only an agent may use (`address_via: agent`) never takes a cloud location.
 */
export function checkHttpEndpoints(config: JsonObject, envs: readonly StoredEnv[], runEnvIds: readonly string[], via: CheckVia): void {
  const path = config['path'];
  if (typeof path !== 'string') throw invalid('body.config.path', 'a path is required');
  for (const env of envs) {
    if (!runEnvIds.includes(env.envId) || env.baseUrl === null) continue;
    if (via === 'cloud' && env.addressVia === 'agent') throw invalid('body.run_from', 'an address that only an agent may use is not checked from the cloud');
    const issues = validateHttpUrl(env.baseUrl, path, { via: env.addressVia === 'agent' ? 'agent' : via });
    const [first] = issues;
    if (first !== undefined) throw invalid('body.config.path', `the address of an environment with this path: ${first.key}`);
  }
}

export interface Timing {
  readonly intervalS: number;
  readonly timeoutMs: number;
  readonly runFrom: readonly string[];
  readonly minLocations: number;
}

/** Timeout within the interval (Q-36), and a confirmation that can be reached: min_locations at most the number of locations. */
export function checkTiming(timing: Timing): void {
  if (!validateTimeout(timing.timeoutMs, timing.intervalS, TIMEOUT_BOUNDS).ok) throw invalid('body.timeout_ms', 'the timeout must not exceed the interval');
  if (timing.minLocations > timing.runFrom.length) throw invalid('body.min_locations', 'min_locations exceeds the number of locations');
}

/** A heartbeat schedule that can fire in its zone. */
export function checkHeartbeat(config: JsonObject, nowMs: number): void {
  const cron = config['cron'];
  const tz = config['tz'];
  const grace = config['grace_min'];
  if (typeof cron !== 'string' || typeof tz !== 'string' || typeof grace !== 'number') throw invalid('body.config', 'a heartbeat needs cron, tz and grace_min');
  const result = validateHeartbeatConfig({ cron, tz, grace_min: grace }, HEARTBEAT_DST_FOR_VALIDATION, nowMs);
  if (!result.ok) {
    const key = result.issues[0]?.key ?? '';
    throw invalid(key.includes('time_zone') ? 'body.config.tz' : 'body.config.cron', `the schedule cannot be used: ${key}`);
  }
}
