// The only file of this feature that imports @dozor/contracts (services, checks, common). Everything else imports from here.
import { CHECK_KINDS, MAX_PAGE_LIMIT, Page, SERVICE_TYPES, isKnown, list, toClient } from '@dozor/contracts/common';
import { Check, TestCheckRequest, TestCheckResponse } from '@dozor/contracts/checks';
import { BaseUrl, CreateServiceRequest, HistoryItem, MAX_HISTORY_DAYS, Service, ServiceEnv, ServiceHistory, SetServiceEnvRequest, UpdateServiceRequest } from '@dozor/contracts/services';

const CLIENT_SERVICE = toClient(Service);
const CLIENT_SERVICE_ENV = toClient(ServiceEnv);
const CLIENT_SERVICE_PAGE = toClient(Page(Service));
const CLIENT_CHECKS = toClient(list(Check, 1000));
const CLIENT_PROBE = toClient(TestCheckResponse);
const CLIENT_HISTORY = toClient(ServiceHistory);

/** GET /services/{id}/history (S3/K6, T-342) as the tolerant client schema reads it; null when the answer does not match. */
export function parseHistoryAnswer(raw: unknown) {
  const parsed = CLIENT_HISTORY.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
export type HistoryAnswer = NonNullable<ReturnType<typeof parseHistoryAnswer>>;
/** A timeline item of a kind this client knows (incident, deploy, maintenance, check change); a newer server may send others. */
export const isKnownHistoryItem = isKnown(HistoryItem);
/** Day cells of the longest window and items of one page: the bounds of the contract, which the open client schema does not repeat. */
export const HISTORY_MAX_DAYS: number = MAX_HISTORY_DAYS;
export const HISTORY_MAX_PAGE_ITEMS: number = MAX_PAGE_LIMIT;

/** A service as the tolerant client schema reads it (typed by the contract). An unknown enum value stays a string. */
export type ServiceRecord = NonNullable<ReturnType<typeof parseService>>;
export type ServicePageRecord = NonNullable<ReturnType<typeof parseServicePage>>;
export type ServiceEnvRecord = ServiceRecord['envs'][number];
export type ServiceDepRecord = ServiceRecord['deps'][number];
export type ProbeAnswer = NonNullable<ReturnType<typeof parseProbe>>;

/** Service types in the order of the wizard of the mockup (S5). */
export const KNOWN_SERVICE_TYPES: readonly string[] = SERVICE_TYPES;

/** A kind of check the form of features/checks (K1) can edit: a kind of a newer server is shown, never offered for editing. */
export const isEditableCheckKind = (kind: string): boolean => (CHECK_KINDS as readonly string[]).includes(kind);

/**
 * `summary` of a service and `stats` of a check (T-413) are optional parts of the contract that the rows read on their own and
 * tolerantly (source.ts: a malformed one is "no data"). They are left out of the contract parse, so one bad extension never fails a
 * whole page.
 */
function without(raw: unknown, key: string): unknown {
  if (!isRecord(raw) || !(key in raw)) return raw;
  const rest: Record<string, unknown> = { ...raw };
  delete rest[key];
  return rest;
}
const rowsWithout = (raw: unknown, key: string): unknown => (Array.isArray(raw) ? raw.map((row: unknown) => without(row, key)) : raw);

export function parseService(raw: unknown) {
  const parsed = CLIENT_SERVICE.safeParse(without(raw, 'summary'));
  return parsed.success ? parsed.data : null;
}

/** The answer of `PUT /services/{id}/envs/{env}`; null when it does not match. */
export function parseServiceEnv(raw: unknown) {
  const parsed = CLIENT_SERVICE_ENV.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function parseServicePage(raw: unknown) {
  const parsed = CLIENT_SERVICE_PAGE.safeParse(isRecord(raw) ? { ...raw, items: rowsWithout(raw['items'], 'summary') } : raw);
  return parsed.success ? parsed.data : null;
}

export function parseProbe(raw: unknown) {
  const parsed = CLIENT_PROBE.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const whole = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** What a check says about itself, read from the contract's `Check` (http and ssl are the only kinds this feature shows in detail). */
export interface CheckRecord {
  readonly id: string;
  /** A string: a kind added by a newer server is shown as a plain check. */
  readonly kind: string;
  readonly severity: string;
  readonly intervalS: number | null;
  /** null: the check runs in every environment of the service. */
  readonly envIds: readonly string[] | null;
  /** Where it runs from now (`fra`, `agent:<id>`); only these locations speak for K4. Empty when the row does not say (no reading). */
  readonly runFrom: readonly string[];
  readonly http: HttpView | null;
  readonly ssl: SslView | null;
}

export interface HttpView {
  readonly method: string;
  readonly path: string;
  /** "200", "2xx" or "200, 204"; null when the expectation is not readable. */
  readonly status: string | null;
  readonly jsonPath: string | null;
  readonly equals: string | null;
  readonly maxMs: number | null;
}

export interface SslView {
  readonly host: string;
  readonly port: number;
  readonly warnDays: number;
  readonly critDays: number;
}

function readStatus(v: unknown): string | null {
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.every((x) => typeof x === 'number')) return v.join(', ');
  return null;
}

function readHttp(config: Record<string, unknown>): HttpView | null {
  const method = text(config['method']);
  const path = text(config['path']);
  if (method === null || path === null) return null;
  const expect = isRecord(config['expect']) ? config['expect'] : {};
  const equals = expect['equals'];
  return {
    method,
    path,
    status: readStatus(expect['status']),
    jsonPath: text(expect['json_path']),
    equals: typeof equals === 'string' || typeof equals === 'number' || typeof equals === 'boolean' ? String(equals) : null,
    maxMs: whole(expect['max_ms']),
  };
}

function readSsl(config: Record<string, unknown>): SslView | null {
  const host = text(config['host']);
  const port = whole(config['port']) ?? 443;
  const warnDays = whole(config['warn_days']);
  const critDays = whole(config['crit_days']);
  return host === null || warnDays === null || critDays === null ? null : { host, port, warnDays, critDays };
}

/** The list answer must be a list of checks of the contract; a row that does not match is an error (a half list would hide a check). */
export function parseChecks(raw: unknown): CheckRecord[] {
  const parsed = CLIENT_CHECKS.safeParse(rowsWithout(raw, 'stats'));
  if (!parsed.success) throw new TypeError('checks: the answer does not match the contract');
  return (parsed.data as unknown[]).map((row) => {
    if (!isRecord(row)) throw new TypeError('checks: a row is not an object');
    const id = text(row['id']);
    const kind = text(row['kind']);
    if (id === null || kind === null) throw new TypeError('checks: a row has no id or kind');
    const config = isRecord(row['config']) ? row['config'] : {};
    const envIds = Array.isArray(row['env_ids']) ? row['env_ids'].filter((x): x is string => typeof x === 'string') : null;
    return {
      id,
      kind,
      severity: text(row['severity']) ?? 'critical',
      intervalS: whole(row['interval_s']),
      envIds,
      runFrom: Array.isArray(row['run_from']) && row['run_from'].every((x): x is string => typeof x === 'string') ? row['run_from'] : [],
      http: kind === 'http' ? readHttp(config) : null,
      ssl: kind === 'ssl' ? readSsl(config) : null,
    };
  });
}

/** A service name as the contract wants it (1-120 characters, not shaped like an id). */
export const nameIsValid = (v: string): boolean => CreateServiceRequest.shape.name.safeParse(v).success;
/** An owner team as the contract wants it (1-80 characters). */
export const ownerIsValid = (v: string): boolean => CreateServiceRequest.shape.owner_team.safeParse(v).success;
export const baseUrlIsValid = (v: string): boolean => BaseUrl.safeParse(v).success;

/** The last word before sending: the contract's own schemas. A failure is a client error and nothing is sent. */
export const createRequestIsValid = (r: unknown): boolean => CreateServiceRequest.safeParse(r).success;
export const updateRequestIsValid = (r: unknown): boolean => UpdateServiceRequest.safeParse(r).success;
export const probeRequestIsValid = (r: unknown): boolean => TestCheckRequest.safeParse(r).success;
export const setEnvRequestIsValid = (r: unknown): boolean => SetServiceEnvRequest.safeParse(r).success;

/** Body of `PUT /services/{id}/envs/{env}`: the address of the service in one environment and its on/off switch. */
export interface SetEnvRequest {
  readonly base_url: string | null;
  readonly enabled: boolean;
}

export interface CreateEnvInput {
  readonly env_id: string;
  readonly base_url: string | null;
  readonly enabled: boolean;
}

/** Body of `POST /services`. */
export interface CreateRequest {
  readonly name: string;
  readonly type: string;
  readonly owner_team?: string | null;
  readonly envs: readonly CreateEnvInput[];
}

/** Body of `PATCH /services/{id}`: the type never changes. */
export interface UpdateRequest {
  readonly name?: string;
  readonly owner_team?: string | null;
}

/** Body of `POST /checks/test` for a TCP reachability probe of an address. */
export interface ProbeRequest {
  readonly kind: 'tcp';
  readonly config: { readonly host: string; readonly port: number };
  readonly env_id: string;
  readonly run_from: 'fra';
}
