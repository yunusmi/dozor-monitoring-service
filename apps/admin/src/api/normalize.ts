// Defensive reading of the operator API answers. A malformed or unknown value fails towards "unknown" or an error, never towards
// "healthy" or "0" (checked by normalize.test.ts).
import {
  AdminApiError,
  COMPANY_STATES,
  HEALTH_STATES,
  MAX_PROBES,
  PROBE_KEY,
  REGIONS,
  SIGNUP_FLAGS,
  type CompaniesOverview,
  type CompanyState,
  type CompanySummary,
  type ComponentHealth,
  type HealthSnapshot,
  type HealthState,
  type PlatformTotals,
  type Region,
  type SignupFlag,
} from './types';

export const MAX_COMPANY_ROWS = 1000;
const MAX_TEXT = 200;

const RANK: Readonly<Record<HealthState, number>> = { ok: 0, degraded: 1, unknown: 2, down: 3 };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);
const field = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);
const oneOf = <T extends string>(list: readonly T[], value: unknown): T | null => list.find((item) => item === value) ?? null;
const count = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null);
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' && value.length <= MAX_TEXT ? value : null);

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
  const list = field(raw, 'components');
  if (!Array.isArray(list) || list.length > MAX_PROBES) throw new AdminApiError('invalid_response');
  const seen = new Set<string>();
  const components: ComponentHealth[] = [];
  for (const item of list as readonly unknown[]) {
    const parsed = component(item);
    // A part we cannot even name or that is listed twice means the answer cannot be trusted as a whole.
    if (parsed === null || seen.has(parsed.name)) throw new AdminApiError('invalid_response');
    seen.add(parsed.name);
    components.push(parsed);
  }
  // The reported overall state may only make the picture worse, never better than what the parts say.
  const reported = oneOf(HEALTH_STATES, field(raw, 'state')) ?? 'unknown';
  const state = worstState([reported, worstState(components.map((c) => c.state))]);
  return { state, components };
}

function totals(raw: unknown): PlatformTotals {
  return {
    companies: count(field(raw, 'companies')),
    activeCompanies7d: count(field(raw, 'activeCompanies7d')),
    alerts24h: count(field(raw, 'alerts24h')),
    checksPerMinute: count(field(raw, 'checksPerMinute')),
  };
}

function flagsOf(raw: unknown): readonly SignupFlag[] {
  // No `flags` at all is not "clean": an unknown is shown to the operator (fail closed, like abuse.ts `signals_invalid`).
  if (raw === undefined || raw === null) return ['signals_invalid'];
  if (!Array.isArray(raw)) return ['signals_invalid'];
  const flags = new Set<SignupFlag>();
  // A flag this panel does not know is shown as the generic one: an unknown mark is never read as "clean".
  for (const item of raw as readonly unknown[]) flags.add(oneOf(SIGNUP_FLAGS, item) ?? 'signals_invalid');
  return [...flags];
}

function company(raw: unknown): CompanySummary | null {
  const id = text(field(raw, 'id'));
  const name = text(field(raw, 'name'));
  if (id === null || name === null) return null;
  const region: Region | null = oneOf(REGIONS, field(raw, 'region'));
  const state: CompanyState = oneOf(COMPANY_STATES, field(raw, 'state')) ?? 'unknown';
  // Only the known aggregate fields are copied: anything else in the answer (check details, addresses) never reaches the screen.
  return {
    id,
    name,
    slug: text(field(raw, 'slug')) ?? '',
    members: count(field(raw, 'members')),
    region,
    checks: count(field(raw, 'checks')),
    incidents30d: count(field(raw, 'incidents30d')),
    state,
    flags: flagsOf(field(raw, 'flags')),
  };
}

export function normalizeCompanies(raw: unknown): CompaniesOverview {
  const list = field(raw, 'companies');
  if (!Array.isArray(list)) throw new AdminApiError('invalid_response');
  const rows: CompanySummary[] = [];
  const ids = new Set<string>();
  for (const item of (list as readonly unknown[]).slice(0, MAX_COMPANY_ROWS)) {
    const parsed = company(item);
    if (parsed === null || ids.has(parsed.id)) throw new AdminApiError('invalid_response');
    ids.add(parsed.id);
    rows.push(parsed);
  }
  return { totals: totals(field(raw, 'totals')), companies: rows, truncated: list.length > MAX_COMPANY_ROWS };
}
