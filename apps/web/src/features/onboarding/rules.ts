// Pure rules of the onboarding wizard (O2-O4): no React, no I/O.
import { isHostName, isIpLiteral, parseBaseUrl, slugify } from '@dozor/core/config';
import { envKeyIsValid, MAX_ENVS, nameIsValid, PRODUCTION_KEY, serviceNameIsValid, timeZoneIsValid, type EnvInput } from './contract';

export const MAX_NAME = 120;

/** Private name spaces: the cloud is never asked to knock on them (an agent checks them). */
const INTERNAL_SUFFIXES: readonly string[] = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.intranet', '.corp', '.cluster.local'];
export const STEPS_TOTAL = 4;

// ---- O2 ----

export type NameProblem = 'empty' | 'long' | 'invalid';

export function companyNameProblem(raw: string): NameProblem | null {
  const v = raw.trim();
  if (v === '') return 'empty';
  if (v.length > MAX_NAME) return 'long';
  return nameIsValid(v) ? null : 'invalid';
}

/** The address of the company in Dozor, as the server will most likely derive it. Only a preview: the server decides (409 on a clash). */
export const slugPreview = (name: string): string => slugify(name.trim());

export const zoneProblem = (raw: string): boolean => !timeZoneIsValid(raw.trim());

export function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return '';
  }
}

export function knownZones(): readonly string[] {
  try {
    return typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  } catch {
    return [];
  }
}

export const PRESET_ENVS: readonly EnvInput[] = [
  { name: 'production', key: PRODUCTION_KEY },
  { name: 'staging', key: 'staging' },
  { name: 'development', key: 'development' },
];

export type EnvProblem = 'invalid' | 'duplicate' | 'limit' | null;

/** A custom environment: its key is the slug of the typed name. */
export function customEnv(raw: string, existing: readonly EnvInput[]): { env: EnvInput; problem: null } | { env: null; problem: Exclude<EnvProblem, null> } {
  const name = raw.trim();
  const key = slugify(name);
  if (name === '' || !nameIsValid(name) || !envKeyIsValid(key)) return { env: null, problem: 'invalid' };
  if (existing.some((e) => e.key === key)) return { env: null, problem: 'duplicate' };
  if (existing.length >= MAX_ENVS) return { env: null, problem: 'limit' };
  return { env: { name, key }, problem: null };
}

// ---- O3 ----

export interface ServiceRow {
  readonly id: number;
  readonly name: string;
  readonly url: string;
}

export type RowProblem = 'empty' | 'name' | 'url' | 'https' | 'internal' | 'duplicate';

export interface ParsedAddress {
  readonly baseUrl: string;
  readonly host: string;
  readonly port: number;
  /** Path and nothing else: the check is a GET of it. */
  readonly path: string;
}

/** The address of a row: https only (onboarding), a public host (the cloud must not knock on a private one: that is the agent's). */
export function parseAddress(raw: string): { ok: true; value: ParsedAddress } | { ok: false; problem: 'url' | 'https' | 'internal' } {
  const value = raw.trim();
  if (value === '') return { ok: false, problem: 'url' };
  const parsed = parseBaseUrl(value, { via: 'cloud', onboarding: true });
  if (!parsed.ok) {
    if (parsed.error.code === 'base_url_https_required') return { ok: false, problem: 'https' };
    return { ok: false, problem: parsed.error.code === 'base_url_ip_literal' ? 'internal' : 'url' };
  }
  const { host, port, scheme } = parsed.value;
  const bare = host.replace(/\.$/, '');
  if (isIpLiteral(host) || bare === 'localhost' || INTERNAL_SUFFIXES.some((s) => bare.endsWith(s)) || !bare.includes('.') || !isHostName(bare, false)) return { ok: false, problem: 'internal' };
  let url: URL;
  try {
    url = new URL(parsed.value.url);
  } catch {
    return { ok: false, problem: 'url' };
  }
  const defaultPort = scheme === 'https' ? 443 : 80;
  const path = url.pathname === '' ? '/' : url.pathname;
  return { ok: true, value: { baseUrl: `${scheme}://${bare}${port === defaultPort ? '' : `:${port}`}`, host: bare, port, path } };
}

/** A service name suggested by an address: the first label of the host (`auth.example.com` is `auth`). */
export function nameFromUrl(raw: string): string {
  const parsed = parseAddress(raw);
  if (!parsed.ok) return '';
  const label = parsed.value.host.split('.')[0] ?? '';
  return serviceNameIsValid(label) ? label : '';
}

export function rowProblem(row: ServiceRow, rows: readonly ServiceRow[]): RowProblem | null {
  if (row.name.trim() === '' && row.url.trim() === '') return 'empty';
  if (!serviceNameIsValid(row.name.trim())) return 'name';
  const address = parseAddress(row.url);
  if (!address.ok) return address.problem;
  const name = row.name.trim().toLowerCase();
  return rows.some((r) => r.id !== row.id && r.name.trim().toLowerCase() === name) ? 'duplicate' : null;
}

/** Text pasted into an address field: one address per line (comma and semicolon do not split, an address may hold a comma in a query). */
export function splitPasted(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

export type Verdict = 'idle' | 'checking' | 'ok' | 'down' | 'unknown';

export interface RowResult {
  readonly verdict: Verdict;
  readonly latencyMs: number | null;
  /** The address the verdict is about: a changed address makes the verdict stale. */
  readonly forUrl: string;
}

/** The verdict that still holds for the row as it is now; an edited address is "idle" again. */
export function currentVerdict(row: ServiceRow, result: RowResult | undefined): RowResult {
  return result !== undefined && result.forUrl === row.url.trim() ? result : { verdict: 'idle', latencyMs: null, forUrl: row.url.trim() };
}

/** The rows that may be saved: valid and answering. */
export function savableRows(rows: readonly ServiceRow[], results: ReadonlyMap<number, RowResult>): ServiceRow[] {
  return rows.filter((r) => rowProblem(r, rows) === null && currentVerdict(r, results.get(r.id)).verdict === 'ok');
}
