// What a PromQL expression (an alert rule of Prometheus or Grafana, a query of a Grafana panel) says that Dozor can check by itself.
// Only blackbox-exporter probes name an address: `probe_success{instance="https://api.example.com/health"}` and the like become an
// HTTP check of that URL, `probe_ssl_earliest_cert_expiry{instance=...}` an SSL check of its host. Everything else is custom PromQL
// and stays in the source (Q3 mockup: "оставить в Grafana"). PRODUCT DECISIONS, listed in README.md:
//  - only an exact matcher (`=`) on the label `instance` or `target` names an address; regex and negative matchers name none;
//  - thresholds of the rule (latency, days left) are not taken over: the checks get the defaults (status 2xx; SSL 14 and 3 days);
//  - the interval of an imported probe is DEFAULT_INTERVAL_S (60 s): the evaluation interval of a rule is not a probe interval.
// Cost of the patterns. A name pattern tried at every position of a long run of name characters would rescan the rest of the run from
// each position (quadratic). So SELECTOR and MATCHER may start only where a name starts (the lookbehinds), and every later part stops at
// a fixed delimiter (`{`, `}`, a quote), so each start scans its own segment once. Expressions longer than MAX_EXPRESSION_CHARS are not
// read, and the PromQL of one import together is bounded by MAX_PROMQL_CHARS (FormatError otherwise).
import { FormatError } from './json.ts';
import { MAX_EXPRESSION_CHARS, MAX_PROMQL_CHARS } from './limits.ts';
import { cloudCheck, DEFAULT_INTERVAL_S, DEFAULT_TIMEOUT_MS, type PlannedCheck, type PlannedService, type Skip, type SourceObject, splitHttpUrl } from './model.ts';

export type Probe =
  | { readonly kind: 'http'; readonly origin: string; readonly host: string; readonly path: string }
  | { readonly kind: 'ssl'; readonly host: string; readonly port: number }
  | { readonly kind: 'tcp'; readonly host: string; readonly port: number };

const HTTP_METRICS: ReadonlySet<string> = new Set([
  'probe_success',
  'probe_http_status_code',
  'probe_http_duration_seconds',
  'probe_duration_seconds',
  'probe_http_content_length',
  'probe_http_version',
  'probe_http_ssl',
]);
const SSL_METRICS: ReadonlySet<string> = new Set(['probe_ssl_earliest_cert_expiry', 'probe_tls_version_info', 'probe_ssl_last_chain_expiry_timestamp_seconds']);
const ADDRESS_LABELS: ReadonlySet<string> = new Set(['instance', 'target']);

const SELECTOR = /(?<![A-Za-z0-9_:])([A-Za-z_:][A-Za-z0-9_:]*)\s*\{([^{}]*)\}/g;
const MATCHER = /(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)\s*(=~|!~|!=|=)\s*("[^"\\]*"|'[^'\\]*'|`[^`]*`)/g;
const HOST_PORT = /^([A-Za-z0-9.-]{1,253})(?::(\d{1,5}))?$/;

/** The address labels of one selector: exact matchers only, values without escapes. */
function addresses(matchers: string): string[] {
  const out: string[] = [];
  for (const match of matchers.matchAll(MATCHER)) {
    const [, label = '', op = '', quoted = ''] = match;
    if (op === '=' && ADDRESS_LABELS.has(label)) out.push(quoted.slice(1, -1));
  }
  return out;
}

function hostPort(value: string, defaultPort: number | null): { readonly host: string; readonly port: number } | null {
  const match = HOST_PORT.exec(value);
  if (match === null) return null;
  const port = match[2] === undefined ? defaultPort : Number(match[2]);
  if (port === null || port < 1 || port > 65535) return null;
  return { host: (match[1] ?? '').toLowerCase(), port };
}

/** The probes an expression names; `too_long` for one that is not read at all. */
export function probesOf(expression: string): readonly Probe[] | 'too_long' {
  if (expression.length > MAX_EXPRESSION_CHARS) return 'too_long';
  const out: Probe[] = [];
  for (const selector of expression.matchAll(SELECTOR)) {
    const [, metric = '', matchers = ''] = selector;
    const http = HTTP_METRICS.has(metric);
    const ssl = SSL_METRICS.has(metric);
    if (!http && !ssl) continue;
    for (const value of addresses(matchers)) {
      const url = splitHttpUrl(value);
      if (http && url !== null) out.push({ kind: 'http', origin: url.origin, host: url.host, path: url.path });
      else if (ssl) {
        const target = url === null ? hostPort(value, 443) : hostPort(new URL(url.origin).host, 443);
        if (target !== null) out.push({ kind: 'ssl', ...target });
      }
    }
  }
  return out;
}

/** A blackbox target (`__param_target` of a scrape) with its module: an HTTP probe of a URL or a TCP probe of `host:port`. */
export function targetProbe(target: string, module: string): Probe | null {
  const url = splitHttpUrl(target);
  if (url !== null && !module.includes('tcp') && !module.includes('icmp') && !module.includes('dns')) return { kind: 'http', origin: url.origin, host: url.host, path: url.path };
  if (url === null && module.includes('tcp')) {
    const address = hostPort(target, null);
    if (address !== null) return { kind: 'tcp', ...address };
  }
  return null;
}

/** The name of a service made from probes: the host (with the port when not the default), `http://` kept for plain http. */
function serviceNameOf(origin: string): string {
  return origin.startsWith('https://') ? origin.slice('https://'.length) : origin;
}

interface Draft {
  readonly from: SourceObject[];
  readonly type: PlannedService['type'];
  readonly baseUrl: string;
  readonly name: string;
  readonly checks: Map<string, { from: SourceObject[]; body: Readonly<Record<string, unknown>> }>;
}

const addFrom = (list: SourceObject[], object: SourceObject): void => {
  if (!list.some((o) => o.kind === object.kind && o.name === object.name)) list.push(object);
};

/**
 * Services and checks of the probes of some objects: one service per address (an origin of HTTP probes, a host of SSL or TCP probes),
 * one check per distinct probe. An SSL probe of a host that an HTTP check of the same service reaches over https needs no check of its
 * own: the checks module adds the SSL check of every https host (checks/ssl.ts). Objects without a probe are skipped as custom PromQL.
 */
export interface ProbeSource {
  readonly object: SourceObject;
  /** PromQL that may name probes (rules, panel queries). */
  readonly expressions: readonly string[];
  /** Probes known without PromQL (a blackbox scrape target). */
  readonly probes?: readonly Probe[];
}

export function planProbes(objects: readonly ProbeSource[], keepIn: string): { services: PlannedService[]; skipped: Skip[] } {
  const drafts = new Map<string, Draft>();
  const skipped: Skip[] = [];
  const draftOf = (key: string, make: () => Draft): Draft => {
    const found = drafts.get(key);
    if (found !== undefined) return found;
    const made = make();
    drafts.set(key, made);
    return made;
  };
  const sslLater: { object: SourceObject; host: string; port: number }[] = [];
  let promqlChars = 0;
  for (const { expressions } of objects) for (const expression of expressions) if (expression.length <= MAX_EXPRESSION_CHARS) promqlChars += expression.length;
  if (promqlChars > MAX_PROMQL_CHARS) throw new FormatError('too_large', `the PromQL of the export is longer than ${String(MAX_PROMQL_CHARS)} characters together: import it in parts`);
  for (const { object, expressions, probes: known } of objects) {
    let probes: Probe[] = [...(known ?? [])];
    let tooLong = false;
    for (const expression of expressions) {
      const found = probesOf(expression);
      if (found === 'too_long') tooLong = true;
      else probes = [...probes, ...found];
    }
    if (probes.length === 0) {
      skipped.push({ ...object, reason: tooLong ? 'the expression is too long to read' : `custom PromQL: keep it in ${keepIn}` });
      continue;
    }
    for (const probe of probes) {
      if (probe.kind === 'ssl') {
        sslLater.push({ object, host: probe.host, port: probe.port });
        continue;
      }
      if (probe.kind === 'http') {
        const draft = draftOf(`http ${probe.origin}`, () => ({ from: [], type: 'http', baseUrl: probe.origin, name: serviceNameOf(probe.origin), checks: new Map() }));
        addFrom(draft.from, object);
        const check = draft.checks.get(probe.path) ?? { from: [], body: cloudCheck('http', { method: 'GET', path: probe.path, expect: { status: '2xx' } }, DEFAULT_INTERVAL_S, DEFAULT_TIMEOUT_MS) };
        addFrom(check.from, object);
        draft.checks.set(probe.path, check);
      } else {
        const address = `${probe.host}:${String(probe.port)}`;
        const draft = draftOf(`tcp ${address}`, () => ({ from: [], type: 'server', baseUrl: address, name: address, checks: new Map() }));
        addFrom(draft.from, object);
        const check = draft.checks.get(address) ?? { from: [], body: cloudCheck('tcp', { host: probe.host, port: probe.port }, DEFAULT_INTERVAL_S, DEFAULT_TIMEOUT_MS) };
        addFrom(check.from, object);
        draft.checks.set(address, check);
      }
    }
  }
  for (const { object, host, port } of sslLater) {
    const origin = port === 443 ? `https://${host}` : `https://${host}:${String(port)}`;
    const covering = drafts.get(`http ${origin}`);
    if (covering !== undefined && covering.checks.size > 0) {
      // The SSL check of this host comes with the HTTP check (checks module); the rule belongs to that service.
      addFrom(covering.from, object);
      continue;
    }
    const draft = draftOf(`http ${origin}`, () => ({ from: [], type: 'http', baseUrl: origin, name: serviceNameOf(origin), checks: new Map() }));
    addFrom(draft.from, object);
    const key = `ssl ${host}:${String(port)}`;
    const check = draft.checks.get(key) ?? { from: [], body: cloudCheck('ssl', { host, port }, DEFAULT_INTERVAL_S, DEFAULT_TIMEOUT_MS) };
    addFrom(check.from, object);
    draft.checks.set(key, check);
  }
  const services: PlannedService[] = [...drafts.values()].map((draft) => ({
    from: draft.from,
    name: draft.name,
    type: draft.type,
    baseUrl: draft.baseUrl,
    checks: [...draft.checks.values()].map((check): PlannedCheck => ({ from: check.from, body: check.body })),
  }));
  return { services, skipped };
}
