// The only file of this feature that imports @dozor/contracts (checks, services, agents, secrets, common). Everything else imports from here.
import { toClient, list, isPlainObject, CLOUD_REGIONS, CHECK_KINDS } from '@dozor/contracts/common';
import {
  Check,
  CreateCheckRequest,
  UpdateCheckRequest,
  TestCheckRequest,
  TestCheckResponse,
  SENSITIVE_HEADERS,
  isSensitiveHeaderName,
  DNS_TYPES,
  KAFKA_SASL,
  HTTP_CHECK_METHODS,
  MIN_INTERVAL_S,
  MAX_INTERVAL_S,
  ResultsResponse,
  CertificateReading,
  MAX_CERT_SAN,
  DEFAULT_MIN_LOCATIONS,
} from '@dozor/contracts/checks';
import { Agent } from '@dozor/contracts/agents';
import { Secret, SECRET_TYPES } from '@dozor/contracts/secrets';
import { Service } from '@dozor/contracts/services';

export { CLOUD_REGIONS, CHECK_KINDS, SECRET_TYPES, DNS_TYPES, KAFKA_SASL, HTTP_CHECK_METHODS, SENSITIVE_HEADERS, isSensitiveHeaderName, MIN_INTERVAL_S, MAX_INTERVAL_S, DEFAULT_MIN_LOCATIONS };

const CLIENT_SERVICE = toClient(Service);
const CLIENT_AGENTS = toClient(list(Agent, 1000));
const CLIENT_SECRETS = toClient(list(Secret, 1000));
const CLIENT_CHECK = toClient(Check);
const CLIENT_CHECK_LIST = toClient(list(Check, 1000));
const CLIENT_TEST = toClient(TestCheckResponse);
const CLIENT_RESULTS = toClient(ResultsResponse);
const CLIENT_CERT = toClient(CertificateReading);

export type CheckKind = (typeof CHECK_KINDS)[number];
export type SecretType = (typeof SECRET_TYPES)[number];

/** Body of `POST /services/{id}/checks` and of `POST /checks/test`: what the contract schema accepts. */
export interface CreateBody {
  readonly kind: CheckKind;
  readonly config: Readonly<Record<string, unknown>>;
  readonly severity: string;
  readonly [field: string]: unknown;
}

export const isKnownKind = (k: string): k is CheckKind => (CHECK_KINDS as readonly string[]).includes(k);

/** The last word on a request: a body the contract would refuse is a client error and nothing is sent. */
export function createBodyIsValid(body: unknown): boolean {
  return CreateCheckRequest.safeParse(body).success;
}

export function testBodyIsValid(body: unknown): boolean {
  return TestCheckRequest.safeParse(body).success;
}

/** Body of `PATCH /checks/{id}`: `kind` is required and never changes, an omitted field stays as it is, `config` replaces the whole config. */
export function updateBodyIsValid(body: unknown): boolean {
  return UpdateCheckRequest.safeParse(body).success;
}

/** A saved check as the form and the list read it. `kind` is a string: a kind of a newer server is kept and shown, never guessed. */
export interface StoredCheck {
  readonly id: string;
  readonly serviceId: string;
  readonly kind: string;
  /** The config as the contract reads it (secrets only as `{secret: name}`); the heartbeat token, when sent, is never written back. */
  readonly config: Readonly<Record<string, unknown>>;
  readonly severity: string;
  /** null for a heartbeat (it runs by cron) and for a kind this client does not know. */
  readonly intervalS: number | null;
  readonly timeoutMs: number | null;
  /** `fra`, `hel`, `msk` or `agent:<id>`; empty for a heartbeat. */
  readonly runFrom: readonly string[];
  /** null: every environment of the service. */
  readonly envIds: readonly string[] | null;
  readonly minLocations: number | null;
  /**
   * The config the server sent holds keys this client does not know (the client schema drops them, `toClient`): `config` above lacks
   * them, so a PATCH that replaces the config would delete them on the server. Absent: none (a check made by the client itself).
   */
  readonly foreignConfig?: boolean;
}

/** A config is a few levels deep; anything deeper than this is "not equal" (fails closed: nothing is taken as unchanged). */
const MAX_JSON_DEPTH = 32;

/** Two JSON values are equal: the same keys (in any order) with equal values, arrays in the same order. */
export function jsonEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true;
  if (depth >= MAX_JSON_DEPTH) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => jsonEqual(x, b[i], depth + 1));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k], b[k], depth + 1));
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const whole = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : null);
const strings = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x): x is string => typeof x === 'string') ? v : null);

/**
 * One row read by the open schema of the contract; null when it lacks what every check has. `raw` is the row as the server sent it: a
 * config key the open schema dropped makes the check `foreignConfig`.
 */
function readStored(row: unknown, raw: unknown): StoredCheck | null {
  if (!isPlainObject(row)) return null;
  const id = str(row['id']);
  const serviceId = str(row['service_id']);
  const kind = str(row['kind']);
  const config = row['config'];
  if (id === null || serviceId === null || kind === null || !isPlainObject(config)) return null;
  const envIds = row['env_ids'] === null || row['env_ids'] === undefined ? null : strings(row['env_ids']);
  // a list of environments that cannot be read must not turn into "every environment"
  if (envIds === null && row['env_ids'] !== null && row['env_ids'] !== undefined) return null;
  return {
    id,
    serviceId,
    kind,
    config,
    severity: str(row['severity']) ?? 'critical',
    intervalS: whole(row['interval_s']),
    timeoutMs: whole(row['timeout_ms']),
    runFrom: strings(row['run_from']) ?? [],
    envIds,
    minLocations: whole(row['min_locations']),
    foreignConfig: !jsonEqual(isPlainObject(raw) ? raw['config'] : undefined, config),
  };
}

/** `GET /checks/{id}` and the answer of `PATCH /checks/{id}`: a check the contract cannot read is an error, never a blank form. */
export function parseStoredCheck(raw: unknown): StoredCheck {
  const parsed = CLIENT_CHECK.safeParse(raw);
  const check = parsed.success ? readStored(parsed.data, raw) : null;
  if (check === null) throw new TypeError('checks: the check does not match the contract');
  return check;
}

/** `GET /services/{id}/checks`: a row that does not match is an error (a half list would hide a check). */
export function parseStoredChecks(raw: unknown): StoredCheck[] {
  const parsed = CLIENT_CHECK_LIST.safeParse(raw);
  if (!parsed.success) throw new TypeError('checks: the list of checks does not match the contract');
  const rows: unknown[] = Array.isArray(raw) ? raw : [];
  return parsed.data.map((row, i) => {
    const check = readStored(row, rows[i]);
    if (check === null) throw new TypeError('checks: a check of the list does not match the contract');
    return check;
  });
}

/** The first problem of a body: the path of the field (`config.port`) or null when it is fine. */
export function firstIssuePath(body: unknown): readonly (string | number)[] | null {
  const parsed = CreateCheckRequest.safeParse(body);
  if (parsed.success) return null;
  const issue = parsed.error.issues[0];
  return issue === undefined ? [] : (issue.path as readonly (string | number)[]);
}

export interface ServiceEnvEntry {
  readonly envId: string;
  readonly baseUrl: string | null;
  readonly enabled: boolean;
  /** A name for the environment when the session does not know the id (the contract has none: only the fake brings it). */
  readonly label?: string;
}

export interface ServiceInfo {
  readonly id: string;
  readonly name: string;
  /** `managed_by` of the service as sent (the client schema reads it as any string): `terraform` makes the form say so (T-402). */
  readonly managedBy: string | null;
  readonly envs: readonly ServiceEnvEntry[];
}

export function parseServiceInfo(raw: unknown): ServiceInfo | null {
  const parsed = CLIENT_SERVICE.safeParse(raw);
  if (!parsed.success) return null;
  const s = parsed.data;
  return { id: s.id, name: s.name, managedBy: s.managed_by, envs: s.envs.map((e) => ({ envId: e.env_id, baseUrl: e.base_url, enabled: e.enabled })) };
}

export interface AgentInfo {
  readonly id: string;
  readonly name: string;
  readonly envIds: readonly string[];
  readonly online: boolean;
}

/** A list the contract cannot read is an error (a half list would hide an agent): the form then offers the cloud locations only. */
export function parseAgents(raw: unknown): AgentInfo[] {
  const parsed = CLIENT_AGENTS.safeParse(raw);
  if (!parsed.success) throw new TypeError('checks: the list of agents does not match the contract');
  return parsed.data.map((a) => ({ id: a.id, name: a.name, envIds: [...a.env_ids], online: a.status === 'online' }));
}

export interface SecretInfo {
  readonly name: string;
  /** One of SECRET_TYPES, or a string of a newer server. */
  readonly type: string;
}

/** Only names and types: the form never sees a value (the server never sends one). */
export function parseSecrets(raw: unknown): SecretInfo[] {
  const parsed = CLIENT_SECRETS.safeParse(raw);
  if (!parsed.success) throw new TypeError('checks: the list of secrets does not match the contract');
  return parsed.data.map((s) => ({ name: s.name, type: s.type }));
}

export function parseCreated(raw: unknown): { readonly id: string } {
  const parsed = CLIENT_CHECK.safeParse(raw);
  const id: unknown = parsed.success ? parsed.data.id : null;
  if (typeof id !== 'string') throw new TypeError('checks: the saved check does not match the contract');
  return { id };
}

export interface TestOutcome {
  readonly ok: boolean;
  readonly status: number | null;
  readonly latencyMs: number | null;
  readonly phases: { readonly dns: number | null; readonly tcp: number | null; readonly tls: number | null; readonly ttfb: number | null };
  /** Customer data (a response body): shown as text only. */
  readonly bodyPreview: string | null;
  readonly assertions: readonly { readonly name: string; readonly ok: boolean }[];
  readonly error: string | null;
}

/**
 * K4 (T-350): the certificate one SSL result saw, as the API serves it (contract `CertificateReading`): the server's own certificate
 * from the stored details, `daysLeft` counted by the API when the page was read. `san` null: the result does not store the names.
 */
export interface ServedCert {
  /** The issuer as the certificate names it (`CN=R11, O=Let's Encrypt, C=US`): data, never translated; null when not said. */
  readonly issuer: string | null;
  /** ISO time the certificate ends. */
  readonly validTo: string;
  /** Whole days left (negative: expired). */
  readonly daysLeft: number;
  readonly san: readonly string[] | null;
  /** `TLSv1.3` as the TLS library names it; null when not said. */
  readonly tls: string | null;
}

/** One raw result of a check (`GET /checks/{id}/results`, newest first). */
export interface RawResult {
  readonly time: string;
  /** Where it ran from (`fra`, `agent:<id>`): one point per location and round. */
  readonly location: string;
  readonly outcome: 'ok' | 'fail' | 'no_data';
  readonly error: string | null;
  /** The certificate this result saw (SSL checks only); null when none was served or it cannot be read. */
  readonly cert: ServedCert | null;
}

const nameList = (v: unknown): string[] | null =>
  Array.isArray(v) && v.length <= MAX_CERT_SAN && v.every((x): x is string => typeof x === 'string' && x !== '') ? v : null;

/**
 * The `cert` of a raw point, or null. Fails closed: a reading the client cannot fully read (an unreadable date, days that are not a
 * whole number, names that are not a list of texts, a field of the wrong type) is no reading, never a partial one; the point itself
 * still counts (parseRawResults reads the certificates apart from the page).
 */
export function readServedCert(raw: unknown): ServedCert | null {
  if (raw === null || raw === undefined) return null;
  const parsed = CLIENT_CERT.safeParse(raw);
  if (!parsed.success) return null;
  const c: unknown = parsed.data;
  if (!isPlainObject(c)) return null;
  const validTo = c['valid_to'];
  const daysLeft = c['days_left'];
  const issuer = c['issuer'];
  const tls = c['tls'];
  const san = c['san'];
  if (typeof validTo !== 'string' || Number.isNaN(Date.parse(validTo))) return null;
  if (typeof daysLeft !== 'number' || !Number.isSafeInteger(daysLeft)) return null;
  if (issuer !== null && typeof issuer !== 'string') return null;
  if (tls !== null && typeof tls !== 'string') return null;
  const names = san === null ? null : nameList(san);
  if (san !== null && names === null) return null;
  return {
    issuer: issuer === null || issuer.trim() === '' ? null : issuer,
    validTo,
    daysLeft,
    san: names,
    tls: tls === null || tls === '' ? null : tls,
  };
}

/**
 * The `cert` of each point is taken out before the page is read against the contract and read by itself (`readServedCert`): a
 * certificate this client cannot read is that point's "no certificate", never a failure of the whole page (the verdicts stay).
 */
function withoutCerts(raw: unknown): { readonly page: unknown; readonly certs: readonly unknown[] } {
  if (!isPlainObject(raw) || !Array.isArray(raw['points'])) return { page: raw, certs: [] };
  const points: unknown[] = raw['points'];
  const certs = points.map((point) => (isPlainObject(point) ? point['cert'] : undefined));
  const stripped = points.map((point) => {
    if (!isPlainObject(point)) return point;
    return Object.fromEntries(Object.entries(point).filter(([key]) => key !== 'cert'));
  });
  return { page: { ...raw, points: stripped }, certs };
}

/**
 * The points of a page of raw results, newest first; empty when the window holds none. An answer off the contract, or a page of
 * aggregates (asked for raw points, so it is not what was asked), is an error: it must never read as "nothing wrong".
 */
export function parseRawResults(raw: unknown): RawResult[] {
  const { page, certs } = withoutCerts(raw);
  const parsed = CLIENT_RESULTS.safeParse(page);
  if (!parsed.success || parsed.data.step !== null) throw new TypeError('checks: the results do not match the contract');
  return parsed.data.points.map((point: unknown, index: number) => {
    if (!isPlainObject(point)) throw new TypeError('checks: a raw result was expected');
    const time = point['time'];
    const location = point['location'];
    const outcome = point['outcome'];
    const error = point['error'];
    if (typeof time !== 'string' || Number.isNaN(Date.parse(time)) || typeof location !== 'string' || typeof outcome !== 'string') {
      throw new TypeError('checks: a raw result was expected');
    }
    // an outcome of a newer server says nothing this client understands: no reading, never "ok"
    const known = outcome === 'ok' || outcome === 'fail' ? outcome : 'no_data';
    return { time, location, outcome: known, error: typeof error === 'string' ? error : null, cert: readServedCert(certs[index]) };
  });
}

export function parseTestOutcome(raw: unknown): TestOutcome {
  const parsed = CLIENT_TEST.safeParse(raw);
  if (!parsed.success) throw new TypeError('checks: the test answer does not match the contract');
  const r = parsed.data;
  return {
    ok: r.ok,
    status: r.status,
    latencyMs: r.latency_ms,
    phases: { dns: r.phases.dns, tcp: r.phases.tcp, tls: r.phases.tls, ttfb: r.phases.ttfb },
    bodyPreview: r.body_preview,
    assertions: r.assertions.map((a) => ({ name: a.name, ok: a.ok })),
    error: r.error ?? null,
  };
}
