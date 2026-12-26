// Defensive reading of the operator API answers (`@dozor/contracts/admin`). A malformed or unknown value fails towards "unknown" or an
// error, never towards "healthy", "clean" or "0" (checked by normalize.test.ts). Only the fields named here are copied: anything else an
// answer carries (check details, addresses) never reaches the screen.
import {
  AdminApiError,
  COMPANY_STATES,
  HEALTH_STATES,
  MAX_OPEN_FLAGS,
  MAX_PAGE,
  MAX_PROBES,
  PROBE_KEY,
  REGIONS,
  SIGNUP_FLAGS,
  type CompaniesPage,
  type CompanyState,
  type CompanySummary,
  type ComponentHealth,
  type DeliveryCount,
  type HealthSnapshot,
  type HealthState,
  type OpenFlags,
  type PlatformTotals,
  type Region,
  type RegionLoad,
  type RegionProbe,
  type RegionStatus,
  type SignupFlag,
  type SignupSignal,
  type SignupsPage,
  type SignupThresholds,
  type StoredFlag,
} from './types';

const MAX_TEXT = 200;
/** Bounds of the lists inside the totals (the contract's own: 200 delivery rows, 50 regions). */
const MAX_DELIVERY_ROWS = 200;
const MAX_LOAD_ROWS = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RANK: Readonly<Record<HealthState, number>> = { ok: 0, degraded: 1, unknown: 2, down: 3 };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);
const field = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);
const oneOf = <T extends string>(list: readonly T[], value: unknown): T | null => list.find((item) => item === value) ?? null;
const count = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null);
const positive = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);
const days = (value: unknown): number | null => {
  const n = count(value);
  return n === null || n < 1 ? null : n;
};
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' && value.length <= MAX_TEXT ? value : null);
const flag = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

function time(value: unknown): Date | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** A list field the contract requires: not a list, or longer than its bound, makes the whole answer untrustworthy. */
function requiredList(raw: unknown, key: string, max: number): readonly unknown[] {
  const list = field(raw, key);
  if (!Array.isArray(list) || list.length > max) throw new AdminApiError('invalid_response');
  return list as readonly unknown[];
}

/** `next_cursor` is a uuid or null. Anything else (missing too) is not read as "the last page": the answer is refused. */
function cursorOf(raw: unknown): string | null {
  const next = field(raw, 'next_cursor');
  if (next === null) return null;
  if (!isUuid(next)) throw new AdminApiError('invalid_response');
  return next;
}

// ---- health ------------------------------------------------------------------------------------------------------------------
function component(raw: unknown): ComponentHealth | null {
  const name = field(raw, 'name');
  if (typeof name !== 'string' || !PROBE_KEY.test(name)) return null;
  const state = oneOf(HEALTH_STATES, field(raw, 'state'));
  if (state === null) return { name, state: 'unknown', code: 'report_invalid' };
  if (state === 'ok') return { name, state, code: null };
  const code = field(raw, 'code');
  return { name, state, code: typeof code === 'string' && PROBE_KEY.test(code) ? code : 'unspecified' };
}

/** The worst of the states; `unknown` is worse than `degraded`, better than `down`; no part known is `unknown`, not `ok`. */
export function worstState(states: readonly HealthState[]): HealthState {
  return states.reduce<HealthState>((worst, state) => (RANK[state] > RANK[worst] ? state : worst), states.length === 0 ? 'unknown' : 'ok');
}

export function normalizeHealth(raw: unknown): HealthSnapshot {
  const list = requiredList(raw, 'components', MAX_PROBES);
  const seen = new Set<string>();
  const components: ComponentHealth[] = [];
  for (const item of list) {
    const parsed = component(item);
    // A part we cannot even name or that is listed twice means the answer cannot be trusted as a whole.
    if (parsed === null || seen.has(parsed.name)) throw new AdminApiError('invalid_response');
    seen.add(parsed.name);
    components.push(parsed);
  }
  const unmonitored: string[] = [];
  for (const item of requiredList(raw, 'unmonitored', MAX_PROBES)) {
    if (typeof item !== 'string' || !PROBE_KEY.test(item)) throw new AdminApiError('invalid_response');
    if (!unmonitored.includes(item)) unmonitored.push(item);
  }
  // The reported overall state may only make the picture worse, never better than what the parts say.
  const reported = oneOf(HEALTH_STATES, field(raw, 'state')) ?? 'unknown';
  const state = worstState([reported, worstState(components.map((c) => c.state))]);
  return { state, components, unmonitored, checkedAt: time(field(raw, 'checked_at')) };
}

// ---- companies ---------------------------------------------------------------------------------------------------------------
function deliveries(raw: unknown): readonly DeliveryCount[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_DELIVERY_ROWS) return null;
  const rows: DeliveryCount[] = [];
  for (const item of raw as readonly unknown[]) {
    const channel = text(field(item, 'channel'));
    const status = text(field(item, 'status'));
    const n = count(field(item, 'deliveries'));
    // One unreadable row makes the whole list unknown: a sum without it would understate.
    if (channel === null || status === null || n === null) return null;
    rows.push({ channel, status, deliveries: n });
  }
  return rows;
}

function probe(raw: unknown): RegionProbe {
  const name = text(field(raw, 'name'));
  if (!name || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new AdminApiError('invalid_response');
  const version = text(field(raw, 'version'));
  return {
    name,
    state: oneOf(HEALTH_STATES, field(raw, 'state')) ?? 'unknown',
    lastSeenAt: time(field(raw, 'last_seen_at')),
    version: version !== null && /^[a-zA-Z0-9._+-]{1,64}$/.test(version) ? version : null,
    checksRunning: count(field(raw, 'checks_running')),
    queueLagMs: count(field(raw, 'queue_lag_ms')),
  };
}

export function normalizeLimits(raw: unknown, org: string) {
  const maximum = count(field(raw, 'max_unverified_checks'));
  const interval = count(field(raw, 'min_interval_seconds'));
  const total = count(field(raw, 'checks_total'));
  const used = count(field(raw, 'unverified_checks'));
  if (field(raw, 'org_id') !== org || !maximum || !interval || total === null || (used !== null && used > total)) {
    throw new AdminApiError('invalid_response');
  }
  return { maximum, interval, total, used };
}

export function normalizeRegions(raw: unknown): { items: RegionStatus[]; checkedAt: Date | null } {
  const seen = new Set<string>();
  const items = requiredList(raw, 'items', MAX_LOAD_ROWS).map((item) => {
    const row = load([item])?.[0];
    if (!row || !/^[a-z0-9_-]{1,20}$/.test(row.region) || seen.has(row.region)) throw new AdminApiError('invalid_response');
    seen.add(row.region);
    const probes = field(item, 'probes') === null ? null : requiredList(item, 'probes', MAX_PROBES).map(probe);
    if (probes !== null && new Set(probes.map((p) => p.name)).size !== probes.length) throw new AdminApiError('invalid_response');
    return { ...row, probes };
  });
  return { items, checkedAt: time(field(raw, 'checked_at')) };
}

function load(raw: unknown): readonly RegionLoad[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_LOAD_ROWS) return null;
  const rows: RegionLoad[] = [];
  for (const item of raw as readonly unknown[]) {
    const region = text(field(item, 'region'));
    const checks = count(field(item, 'checks'));
    const rpm = field(item, 'runs_per_minute');
    if (region === null || checks === null || typeof rpm !== 'number' || !Number.isFinite(rpm) || rpm < 0) return null;
    rows.push({ region, checks, runsPerMinute: rpm });
  }
  return rows;
}

export function normalizeTotals(raw: unknown): PlatformTotals {
  return {
    companies: count(field(raw, 'companies')),
    companiesNew: count(field(raw, 'companies_new')),
    newDays: days(field(raw, 'new_days')),
    companiesDeleting: count(field(raw, 'companies_deleting')),
    activeBySessions: count(field(raw, 'active_by_sessions')),
    activeByChanges: count(field(raw, 'active_by_changes')),
    activeDays: days(field(raw, 'active_days')),
    deliveries: deliveries(field(raw, 'deliveries')),
    deliveriesHours: days(field(raw, 'deliveries_hours')),
    load: load(field(raw, 'load')),
  };
}

/**
 * The flags the server named, and whether the list itself could not be read in full (missing, not a list, a flag this panel does not
 * know, too long). Unreadable is never "clean": the screen shows a warning for it, but it is not a flag the server gave, so nothing is
 * offered to act on it.
 */
function readFlags(raw: unknown): { readonly known: readonly SignupFlag[]; readonly unreadable: boolean } {
  if (!Array.isArray(raw)) return { known: [], unreadable: true };
  const known = new Set<SignupFlag>();
  let unreadable = raw.length > SIGNUP_FLAGS.length;
  for (const item of (raw as readonly unknown[]).slice(0, SIGNUP_FLAGS.length + 1)) {
    const name = oneOf(SIGNUP_FLAGS, item);
    if (name === null) unreadable = true;
    else known.add(name);
  }
  return { known: [...known], unreadable };
}

/** For display only: the known flags, and the generic `signals_invalid` mark when the list could not be read in full. */
function flagsOf(raw: unknown): readonly SignupFlag[] {
  const { known, unreadable } = readFlags(raw);
  return unreadable && !known.includes('signals_invalid') ? [...known, 'signals_invalid'] : known;
}

function company(raw: unknown): CompanySummary | null {
  const id = field(raw, 'id');
  const name = text(field(raw, 'name'));
  if (!isUuid(id) || name === null) return null;
  const region: Region | null = oneOf(REGIONS, field(raw, 'region'));
  const state: CompanyState = oneOf(COMPANY_STATES, field(raw, 'state')) ?? 'unknown';
  return {
    id: id.toLowerCase(),
    name,
    inactiveDays: count(field(raw, 'inactive_days')),
    slug: text(field(raw, 'slug')) ?? '',
    region,
    deleting: flag(field(raw, 'deleting')),
    members: count(field(raw, 'members')),
    checks: count(field(raw, 'checks')),
    incidents: count(field(raw, 'incidents')),
    alerts: count(field(raw, 'alerts')),
    state,
    flags: flagsOf(field(raw, 'flags')),
  };
}

export function normalizeCompanies(raw: unknown): CompaniesPage {
  const list = requiredList(raw, 'companies', MAX_PAGE);
  const rows: CompanySummary[] = [];
  const ids = new Set<string>();
  for (const item of list) {
    const parsed = company(item);
    if (parsed === null || ids.has(parsed.id)) throw new AdminApiError('invalid_response');
    ids.add(parsed.id);
    rows.push(parsed);
  }
  return { totals: normalizeTotals(field(raw, 'totals')), companies: rows, nextCursor: cursorOf(raw), windowDays: days(field(raw, 'window_days')) };
}

// ---- sign-ups and abuse flags ------------------------------------------------------------------------------------------------
function signup(raw: unknown): SignupSignal | null {
  const orgId = field(raw, 'org_id');
  // The id is what the operator acts on (it goes into a path): without a valid one the row cannot be trusted.
  if (!isUuid(orgId)) return null;
  const { known, unreadable } = readFlags(field(raw, 'flags'));
  return {
    name: text(field(raw, 'name')),
    slug: text(field(raw, 'slug')),
    orgId: orgId.toLowerCase(),
    createdAt: time(field(raw, 'created_at')),
    addressKnown: flag(field(raw, 'address_known')),
    companiesFromAddress: count(field(raw, 'companies_from_address')),
    checksInFirstWindow: count(field(raw, 'checks_in_first_window')),
    refusedTargets: count(field(raw, 'refused_targets')),
    flags: known,
    flagsUnreadable: unreadable,
  };
}

function thresholds(raw: unknown): SignupThresholds {
  return {
    companiesPerAddress: days(field(raw, 'companies_per_address')),
    checksInFirstWindow: days(field(raw, 'checks_in_first_window')),
    refusedTargets: days(field(raw, 'refused_targets')),
    firstWindowHours: positive(field(raw, 'first_window_hours')),
    lookbackDays: days(field(raw, 'lookback_days')),
  };
}

export function normalizeSignups(raw: unknown): SignupsPage {
  const rows: SignupSignal[] = [];
  const ids = new Set<string>();
  for (const item of requiredList(raw, 'items', MAX_PAGE)) {
    const parsed = signup(item);
    if (parsed === null || ids.has(parsed.orgId)) throw new AdminApiError('invalid_response');
    ids.add(parsed.orgId);
    rows.push(parsed);
  }
  return { items: rows, nextCursor: cursorOf(raw), thresholds: thresholds(field(raw, 'thresholds')) };
}

export function normalizeOpenFlags(raw: unknown): OpenFlags {
  const truncated = field(raw, 'truncated');
  // "Are there more?" unreadable is not "no": the answer is refused.
  if (typeof truncated !== 'boolean') throw new AdminApiError('invalid_response');
  const items: StoredFlag[] = [];
  const seen = new Set<string>();
  for (const item of requiredList(raw, 'items', MAX_OPEN_FLAGS)) {
    const orgId = field(item, 'org_id');
    const name = oneOf(SIGNUP_FLAGS, field(item, 'flag'));
    // An open flag the panel cannot name or act on is not dropped quietly: the list as a whole is refused.
    if (!isUuid(orgId) || name === null) throw new AdminApiError('invalid_response');
    // The route lists open flags only; a cleared one in it is a fault of the answer.
    if (field(item, 'cleared_at') !== null) throw new AdminApiError('invalid_response');
    const key = `${orgId.toLowerCase()}/${name}`;
    if (seen.has(key)) throw new AdminApiError('invalid_response');
    seen.add(key);
    items.push({ name: text(field(item, 'name')), slug: text(field(item, 'slug')), orgId: orgId.toLowerCase(), flag: name, createdAt: time(field(item, 'created_at')) });
  }
  return { items, truncated };
}

export function normalizeAudit(raw: unknown) {
  const seen = new Set<string>();
  const items = requiredList(raw, 'items', MAX_PAGE).map((item) => {
    const id = field(item, 'id');
    const at = time(field(item, 'at'));
    const operator = text(field(item, 'operator_name'));
    const action = text(field(item, 'action'));
    const objectType = text(field(item, 'object_type'));
    const orgId = field(item, 'org_id');
    if (!isUuid(id) || seen.has(id) || !at || !operator || !action || !objectType || (orgId !== null && !isUuid(orgId))) {
      throw new AdminApiError('invalid_response');
    }
    seen.add(id);
    return { id, at, operator, action, objectType, objectId: text(field(item, 'object_id')), orgId, name: text(field(item, 'name')) };
  });
  return { items, nextCursor: cursorOf(raw) };
}
