// Uptime Kuma: the JSON backup (Settings -> Backup -> Export: `{version, notificationList, monitorList, proxyList}`). Uptime Kuma has
// no HTTP API for its monitors, so there is no URL import (the URL form is refused in sources.ts).
//
// Mapping (PRODUCT DECISIONS of T-084, listed in README.md and the report; each one is a constant or a reason below):
//  - one monitor = one service named like the monitor, with its address in the target environment, and one check;
//  - `http` -> an HTTP check (base URL = scheme://host[:port], path = path + query, accepted status codes as one code, a class or a
//    list of at most 20 codes); `port` -> a TCP check; `dns` -> a DNS check (the resolver of the monitor is not kept: Dozor asks its
//    own public resolver);
//  - skipped: paused monitors, inverted ("upside down") ones, ones that ignore TLS errors, keyword and JSON-query monitors (Dozor has
//    no body assertion of that kind), monitors with headers, a body or credentials (credentials are never imported), push monitors
//    (the ping URL changes: a heartbeat is made by hand), ping, groups (their monitors are imported one by one), every other type;
//  - notifications and proxies are found and skipped (they hold credentials).
// The interval is clamped into 30 s..1 day (model.ts intervalOf); retries do not change the flapping window (defaults 2 of 3).
import { hasUserinfo, HTTP_CHECK_METHODS, DNS_TYPES } from '@dozor/contracts/common';
import { FormatError, type Json, type JsonRecord, bool, isRecord, list, num, records, str } from './json.ts';
import { MAX_OBJECTS } from './limits.ts';
import { cleanName, cloudCheck, type Discovery, intervalOf, type PlannedService, type Skip, type SourceObject, splitHttpUrl, timeoutOf } from './model.ts';

/** Monitor types of Uptime Kuma 1.x and 2.x that are named in a skip reason (any other type is "an unknown type"). */
const KNOWN_TYPES: ReadonlySet<string> = new Set([
  'http', 'port', 'ping', 'keyword', 'json-query', 'grpc-keyword', 'dns', 'docker', 'real-browser', 'push', 'steam', 'gamedig', 'mqtt',
  'kafka-producer', 'sqlserver', 'postgres', 'mysql', 'mongodb', 'radius', 'redis', 'group', 'tailscale-ping', 'snmp', 'rabbitmq', 'smtp',
]);

const REASONS = {
  paused: 'paused in Uptime Kuma',
  upsideDown: 'an inverted (upside down) monitor has no equivalent',
  ignoreTls: 'a monitor that ignores TLS errors has no equivalent',
  keyword: 'keyword and JSON-query assertions have no equivalent yet',
  headers: 'headers and request bodies are not imported (they may hold credentials)',
  credentials: 'credentials are not imported: add the check by hand with a secret',
  push: 'a push monitor gets a new ping URL: add a heartbeat check by hand',
  ping: 'Dozor has no ping (ICMP) check',
  group: 'a group is not imported; its monitors are',
  url: 'the URL is not a plain http(s) URL',
  method: 'the HTTP method is not supported',
  status: 'the accepted status codes cannot be expressed (one code, one class or at most 20 codes)',
  host: 'the monitor has no host or port',
  dnsType: 'the DNS record type is not supported',
  notification: 'notification channels are not imported (they hold credentials)',
  proxy: 'proxies are not imported',
  unreadable: 'not a readable object',
} as const;

const DATABASE_TYPES: ReadonlySet<string> = new Set(['postgres', 'mysql', 'sqlserver', 'mongodb', 'redis', 'rabbitmq', 'kafka-producer', 'mqtt', 'radius', 'smtp', 'snmp']);

const MAX_STATUS_CODES = 20;

/** Accepted status codes of Kuma (`["200-299"]`, `["200", "301"]`) as the HTTP check takes them, or null. */
export function statusOf(codes: readonly Json[] | undefined): number | string | number[] | null {
  if (codes === undefined || codes.length === 0) return '2xx';
  const ranges: [number, number][] = [];
  for (const code of codes) {
    if (typeof code !== 'string') return null;
    const match = /^\s*(\d{3})\s*(?:-\s*(\d{3})\s*)?$/.exec(code);
    if (match === null) return null;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    if (from < 100 || to > 599 || to < from) return null;
    ranges.push([from, to]);
  }
  const [only] = ranges;
  if (ranges.length === 1 && only !== undefined && only[0] % 100 === 0 && only[1] === only[0] + 99) return `${String(only[0] / 100)}xx`;
  const all = new Set<number>();
  for (const [from, to] of ranges) {
    if (to - from + 1 > MAX_STATUS_CODES) return null;
    for (let code = from; code <= to; code += 1) all.add(code);
    if (all.size > MAX_STATUS_CODES) return null;
  }
  const sorted = [...all].sort((x, y) => x - y);
  return sorted.length === 1 && sorted[0] !== undefined ? sorted[0] : sorted;
}

/** A text field that says something: not empty, not the `null` / `{}` / `[]` Kuma writes for "none". */
function present(monitor: JsonRecord, key: string): boolean {
  const value = str(monitor, key);
  if (value === undefined) return false;
  const text = value.trim();
  return text !== '' && text !== 'null' && text !== '{}' && text !== '[]';
}

type Mapping = { readonly plan: PlannedService } | { readonly skip: string };

function httpMonitor(monitor: JsonRecord, object: SourceObject): Mapping {
  if (bool(monitor, 'ignoreTls') === true) return { skip: REASONS.ignoreTls };
  const url = str(monitor, 'url') ?? '';
  if (hasUserinfo(url.trim())) return { skip: REASONS.credentials };
  const auth = str(monitor, 'authMethod');
  if (present(monitor, 'basic_auth_user') || present(monitor, 'basic_auth_pass') || (auth !== undefined && auth !== '' && auth !== 'null')) return { skip: REASONS.credentials };
  if (present(monitor, 'headers') || present(monitor, 'body')) return { skip: REASONS.headers };
  const split = splitHttpUrl(url);
  if (split === null) return { skip: REASONS.url };
  const method = (str(monitor, 'method') ?? 'GET').toUpperCase();
  if (!(HTTP_CHECK_METHODS as readonly string[]).includes(method)) return { skip: REASONS.method };
  const status = statusOf(list(monitor, 'accepted_statuscodes'));
  if (status === null) return { skip: REASONS.status };
  const intervalS = intervalOf(num(monitor, 'interval'));
  const check = cloudCheck('http', { method, path: split.path, expect: { status } }, intervalS, timeoutOf(num(monitor, 'timeout'), intervalS));
  return { plan: { from: [object], name: object.name, type: 'http', baseUrl: split.origin, checks: [{ from: [object], body: check }] } };
}

function portMonitor(monitor: JsonRecord, object: SourceObject): Mapping {
  const host = str(monitor, 'hostname')?.trim() ?? '';
  const port = num(monitor, 'port');
  if (host === '' || port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) return { skip: REASONS.host };
  const intervalS = intervalOf(num(monitor, 'interval'));
  const check = cloudCheck('tcp', { host, port }, intervalS, timeoutOf(num(monitor, 'timeout'), intervalS));
  const address = host.includes(':') ? `[${host}]:${String(port)}` : `${host}:${String(port)}`;
  return { plan: { from: [object], name: object.name, type: 'server', baseUrl: address, checks: [{ from: [object], body: check }] } };
}

function dnsMonitor(monitor: JsonRecord, object: SourceObject): Mapping {
  const name = str(monitor, 'hostname')?.trim() ?? '';
  if (name === '') return { skip: REASONS.host };
  const type = (str(monitor, 'dns_resolve_type') ?? 'A').toUpperCase();
  if (!(DNS_TYPES as readonly string[]).includes(type)) return { skip: REASONS.dnsType };
  const intervalS = intervalOf(num(monitor, 'interval'));
  const check = cloudCheck('dns', { name, type }, intervalS, timeoutOf(num(monitor, 'timeout'), intervalS));
  return { plan: { from: [object], name: object.name, type: 'server', baseUrl: null, checks: [{ from: [object], body: check }] } };
}

function mapMonitor(monitor: JsonRecord, object: SourceObject): Mapping {
  const type = str(monitor, 'type') ?? '';
  if (type === 'group') return { skip: REASONS.group };
  if (bool(monitor, 'active') === false || num(monitor, 'active') === 0) return { skip: REASONS.paused };
  if (bool(monitor, 'upsideDown') === true) return { skip: REASONS.upsideDown };
  switch (type) {
    case 'http':
      return httpMonitor(monitor, object);
    case 'port':
      return portMonitor(monitor, object);
    case 'dns':
      return dnsMonitor(monitor, object);
    case 'keyword':
    case 'json-query':
    case 'grpc-keyword':
      return { skip: REASONS.keyword };
    case 'push':
      return { skip: REASONS.push };
    case 'ping':
    case 'tailscale-ping':
      return { skip: REASONS.ping };
    default:
      if (DATABASE_TYPES.has(type)) return { skip: REASONS.credentials };
      return { skip: KNOWN_TYPES.has(type) ? `the monitor type ${type} is not supported` : 'an unknown monitor type' };
  }
}

export function discoverKuma(doc: Json): Discovery {
  if (!isRecord(doc)) throw new FormatError('wrong_source');
  const monitors = list(doc, 'monitorList');
  if (monitors === undefined) throw new FormatError('wrong_source');
  const notifications = list(doc, 'notificationList') ?? [];
  const proxies = list(doc, 'proxyList') ?? [];
  if (monitors.length + notifications.length + proxies.length > MAX_OBJECTS) throw new FormatError('too_many_objects');

  const found: SourceObject[] = [];
  const skipped: Skip[] = [];
  const services: PlannedService[] = [];
  monitors.forEach((item, index) => {
    const fallback = `monitor ${String(index + 1)}`;
    if (!isRecord(item)) {
      const object = { kind: 'monitor', name: fallback };
      found.push(object);
      skipped.push({ ...object, reason: REASONS.unreadable });
      return;
    }
    const object = { kind: 'monitor', name: cleanName(str(item, 'name'), fallback) };
    found.push(object);
    const mapping = mapMonitor(item, object);
    if ('skip' in mapping) skipped.push({ ...object, reason: mapping.skip });
    else services.push(mapping.plan);
  });
  records(notifications).forEach((item, index) => {
    const object = { kind: 'notification', name: cleanName(str(item, 'name'), `notification ${String(index + 1)}`) };
    found.push(object);
    skipped.push({ ...object, reason: REASONS.notification });
  });
  records(proxies).forEach((item, index) => {
    const object = { kind: 'proxy', name: cleanName(str(item, 'host'), `proxy ${String(index + 1)}`) };
    found.push(object);
    skipped.push({ ...object, reason: REASONS.proxy });
  });
  return { found, services, schedules: [], policies: [], skipped };
}
