// The content of a digest (BUSINESS_LOGIC 6: "сервисы, инфраструктура, ресурсы, SSL, алерты за 24 ч"; G3: one summary per environment,
// "Production — сводка за 01.12 Сервисы 11/11 · Инфра 3/3 SSL: auth.padelapp.club — 9 дн. Алерты за 24 ч: 4 · критичных 1 · открытых 0"),
// read in the scope of the company (dozor_app), every statement bounded:
//   - services / infrastructure / resources: the enabled services of the environment whose type the policy puts in the section
//     (INTERIM, params.ts); a service is down while it has an open incident (not resolved) as root service in that environment;
//   - ssl: the newest result (any location, no_data left out) of every SSL check in every environment it runs in, within
//     DIGEST_SSL_LOOKBACK_MS; it needs attention at its days threshold (warning, critical), when it failed otherwise, or without a result;
//   - alerts: the incidents of the environment that started in the 24 h before the slot (core digestWindow); open = not resolved now;
//   - the warnings of the SLO burn rules (BUSINESS_LOGIC 8, x1 over 3 days), whatever the sections: the spec puts them into the digest.
import { type DigestSection, digestWindow } from '@dozor/core/notify';
import type { Query } from '../../notifier/core/rows.ts';
import {
  DIGEST_MAX_ENVS,
  DIGEST_MAX_NAMES,
  DIGEST_MAX_SLO_WARNINGS,
  DIGEST_MAX_SSL_PAIRS,
  DIGEST_SSL_LOOKBACK_MS,
  type DigestPolicy,
  SERVICE_TYPES,
  type ServiceType,
} from '../../notifier/digest/params.ts';
import type { AlertsSection, DigestNotify, EnvDigest, SslAttention, SslEntry, SslSection, Tally } from '../../notifier/digest/payload.ts';
import { sloWarnings } from '../slo-burn/burn.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

class ContentError extends Error {
  override readonly name = 'DigestContentError';
}

const id = (value: unknown): string => {
  if (typeof value !== 'string' || !UUID.test(value)) throw new ContentError('an id of an unexpected shape');
  return value;
};
const int = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ContentError('a count of an unexpected shape');
  return value;
};
const str = (value: unknown): string => {
  if (typeof value !== 'string') throw new ContentError('a text of an unexpected shape');
  return value;
};
const strings = (value: unknown): string[] => {
  if (value === null) return [];
  if (!Array.isArray(value) || !value.every((v): v is string => typeof v === 'string')) throw new ContentError('a list of an unexpected shape');
  return value;
};
const isServiceType = (value: unknown): value is ServiceType => SERVICE_TYPES.some((t) => t === value);

export interface DigestInput {
  readonly orgId: string;
  readonly sections: readonly DigestSection[];
  readonly slotAtMs: number;
  readonly nowMs: number;
  readonly policy: DigestPolicy;
  /** The minimum sample of a burn rule (BurnPolicy.minEvents). */
  readonly minEvents: number;
}

export type DigestContent = Pick<DigestNotify, 'envs' | 'moreEnvs' | 'sloWarnings' | 'moreSloWarnings'>;

interface Env {
  readonly id: string;
  readonly name: string;
}

async function environments(query: Query, orgId: string): Promise<{ envs: Env[]; more: number }> {
  const rows = await query(
    'SELECT id::text AS id, name, (count(*) OVER ())::int AS n FROM environments WHERE org_id = $1 ORDER BY created_at, id LIMIT $2',
    [orgId, DIGEST_MAX_ENVS],
  );
  const envs = rows.map((r) => ({ id: id(r['id']), name: str(r['name']) }));
  const all = rows[0] === undefined ? 0 : int(rows[0]['n']);
  return { envs, more: Math.max(0, all - envs.length) };
}

interface TypeTally {
  readonly env: string;
  readonly type: ServiceType;
  readonly total: number;
  readonly down: number;
  readonly downNames: readonly string[];
}

const TALLY_SQL = `SELECT se.env_id::text AS env_id, s.type, count(*)::int AS total, count(*) FILTER (WHERE d.down)::int AS down,
       (array_agg(s.name ORDER BY s.name) FILTER (WHERE d.down))[1:$3] AS down_names
  FROM service_envs AS se
  JOIN services AS s ON s.org_id = se.org_id AND s.id = se.service_id
  CROSS JOIN LATERAL (
    SELECT EXISTS (SELECT 1 FROM incidents AS i
                    WHERE i.org_id = se.org_id AND i.env_id = se.env_id AND i.root_service_id = se.service_id AND i.status <> 'resolved') AS down
  ) AS d
 WHERE se.org_id = $1 AND se.enabled AND se.env_id = ANY ($2::uuid[])
 GROUP BY se.env_id, s.type`;

async function typeTallies(query: Query, orgId: string, envIds: readonly string[]): Promise<TypeTally[]> {
  const rows = await query(TALLY_SQL, [orgId, [...envIds], DIGEST_MAX_NAMES]);
  return rows.map((r) => {
    const type = r['type'];
    if (!isServiceType(type)) throw new ContentError('a service type of an unexpected shape');
    return { env: id(r['env_id']), type, total: int(r['total']), down: int(r['down']), downNames: strings(r['down_names']) };
  });
}

/** The tally of one section in one environment from the tallies by type. */
export function sectionTally(tallies: readonly TypeTally[], env: string, types: readonly ServiceType[]): Tally {
  let total = 0;
  let down = 0;
  const names: string[] = [];
  for (const t of tallies) {
    if (t.env !== env || !types.includes(t.type)) continue;
    total += t.total;
    down += t.down;
    names.push(...t.downNames);
  }
  const sorted = names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { total, down, downNames: sorted.slice(0, Math.min(DIGEST_MAX_NAMES, down)) };
}

// ---- SSL ----

interface SslPair {
  readonly checkId: string;
  readonly envId: string;
  readonly host: string;
}

/** The host of an SSL check: its config host when it is one, else the name of its service. */
function hostOf(configHost: unknown, service: string): string {
  if (typeof configHost === 'string') {
    const host = configHost.trim();
    if (host.length >= 1 && host.length <= 253) return host;
  }
  return service;
}

async function sslPairs(query: Query, orgId: string, envIds: ReadonlySet<string>): Promise<SslPair[]> {
  const checks = await query(
    `SELECT c.id::text AS id, c.service_id::text AS service_id, c.env_ids::text[] AS env_ids, c.config->>'host' AS host, s.name AS service
       FROM checks AS c JOIN services AS s ON s.org_id = c.org_id AND s.id = c.service_id
      WHERE c.org_id = $1 AND c.kind = 'ssl' ORDER BY c.id LIMIT $2`,
    [orgId, DIGEST_MAX_SSL_PAIRS],
  );
  if (checks.length === 0) return [];
  const services = [...new Set(checks.map((c) => id(c['service_id'])))];
  const enabled = await query('SELECT service_id::text AS service_id, env_id::text AS env_id FROM service_envs WHERE org_id = $1 AND enabled AND service_id = ANY ($2::uuid[])', [
    orgId,
    services,
  ]);
  const envsOf = new Map<string, Set<string>>();
  for (const r of enabled) {
    const service = id(r['service_id']);
    const set = envsOf.get(service) ?? new Set<string>();
    set.add(id(r['env_id']));
    envsOf.set(service, set);
  }
  const pairs: SslPair[] = [];
  for (const c of checks) {
    const serviceEnvs = envsOf.get(id(c['service_id'])) ?? new Set<string>();
    // A check runs in the enabled environments of its service, limited to its own list when it has one.
    const own = c['env_ids'] === null ? null : new Set(strings(c['env_ids']).map(id));
    const host = hostOf(c['host'], str(c['service']));
    for (const env of [...serviceEnvs].sort()) {
      if (!envIds.has(env) || (own !== null && !own.has(env))) continue;
      if (pairs.length >= DIGEST_MAX_SSL_PAIRS) return pairs;
      pairs.push({ checkId: id(c['id']), envId: env, host });
    }
  }
  return pairs;
}

/**
 * $1 checks, $2 environments, $3 their positions (pairs by position), $4 from, $5 to. The newest result of each pair that is not no_data.
 * The pairs are three unnest in one select list (zipped), not a column alias list: the SQL guard of @dozor/database takes any name before
 * "(" for a call and refuses it.
 */
export const SSL_SQL = `SELECT p.i, r.outcome, r.payload->>'level' AS level, r.payload #>> '{details,days_left}' AS days_left
  FROM (SELECT unnest($1::uuid[]) AS check_id, unnest($2::uuid[]) AS env_id, unnest($3::integer[]) AS i) AS p
  LEFT JOIN LATERAL (
    SELECT outcome, payload FROM check_results_of_org
     WHERE check_id = p.check_id AND env_id = p.env_id AND time > $4 AND time <= $5 AND outcome <> 'no_data'
     ORDER BY time DESC LIMIT 1
  ) AS r ON true`;

/** Whether the newest result of a certificate needs attention, and why; null when it is fine. */
export function sslAttention(outcome: unknown, level: unknown): SslAttention | null {
  if (outcome === null || outcome === undefined) return 'no_data';
  if (level === 'critical' || level === 'warning') return level;
  return outcome === 'ok' ? null : 'failed';
}

/** days_left of a stored result as a whole number; null when it is not one. */
export function daysLeftOf(value: unknown): number | null {
  return typeof value === 'string' && /^-?[0-9]{1,6}$/.test(value) ? Number(value) : null;
}

const ATTENTION_ORDER: readonly SslAttention[] = ['critical', 'warning', 'failed', 'no_data'];

/** Soonest expiry first (unknown last), then the worse reason, then the host. */
export function compareSsl(a: SslEntry, b: SslEntry): number {
  if (a.daysLeft !== b.daysLeft) {
    if (a.daysLeft === null) return 1;
    if (b.daysLeft === null) return -1;
    return a.daysLeft - b.daysLeft;
  }
  const byLevel = ATTENTION_ORDER.indexOf(a.level) - ATTENTION_ORDER.indexOf(b.level);
  if (byLevel !== 0) return byLevel;
  return a.host < b.host ? -1 : a.host > b.host ? 1 : 0;
}

async function sslSections(query: Query, orgId: string, envs: readonly Env[], nowMs: number): Promise<Map<string, SslSection>> {
  const out = new Map<string, SslSection>(envs.map((e) => [e.id, { total: 0, attention: 0, entries: [] }]));
  const pairs = await sslPairs(query, orgId, new Set(envs.map((e) => e.id)));
  if (pairs.length === 0) return out;
  const rows = await query(SSL_SQL, [
    pairs.map((p) => p.checkId),
    pairs.map((p) => p.envId),
    pairs.map((_, i) => i + 1),
    new Date(nowMs - DIGEST_SSL_LOOKBACK_MS),
    new Date(nowMs),
  ]);
  if (rows.length !== pairs.length) throw new ContentError('the SSL results do not match the checks');
  const attention = new Map<string, SslEntry[]>();
  const totals = new Map<string, number>();
  for (const r of rows) {
    const pair = pairs[int(r['i']) - 1];
    if (pair === undefined) throw new ContentError('an SSL result of no check');
    totals.set(pair.envId, (totals.get(pair.envId) ?? 0) + 1);
    const level = sslAttention(r['outcome'], r['level']);
    if (level === null) continue;
    const list = attention.get(pair.envId) ?? [];
    list.push({ host: pair.host, daysLeft: r['outcome'] === null ? null : daysLeftOf(r['days_left']), level });
    attention.set(pair.envId, list);
  }
  for (const env of envs) {
    const list = (attention.get(env.id) ?? []).sort(compareSsl);
    out.set(env.id, { total: totals.get(env.id) ?? 0, attention: list.length, entries: list.slice(0, DIGEST_MAX_NAMES) });
  }
  return out;
}

// ---- alerts ----

async function alertSections(query: Query, orgId: string, envIds: readonly string[], slotAtMs: number): Promise<Map<string, AlertsSection>> {
  const { fromMs, toMs } = digestWindow(slotAtMs);
  const rows = await query(
    `SELECT env_id::text AS env_id, count(*)::int AS total, count(*) FILTER (WHERE severity = 'critical')::int AS critical,
            count(*) FILTER (WHERE status <> 'resolved')::int AS open
       FROM incidents WHERE org_id = $1 AND env_id = ANY ($2::uuid[]) AND started_at >= $3 AND started_at < $4 GROUP BY env_id`,
    [orgId, [...envIds], new Date(fromMs), new Date(toMs)],
  );
  const out = new Map<string, AlertsSection>();
  for (const r of rows) out.set(id(r['env_id']), { total: int(r['total']), critical: int(r['critical']), open: int(r['open']) });
  return out;
}

/** Everything the digest of `input.sections` says, as of now (alerts: the 24 h before the slot). */
export async function gatherDigest(query: Query, input: DigestInput): Promise<DigestContent> {
  const { orgId, sections, policy } = input;
  const { envs, more } = await environments(query, orgId);
  const envIds = envs.map((e) => e.id);
  const want = (s: DigestSection): boolean => sections.includes(s);
  const tallies = envs.length > 0 && (want('services') || want('infrastructure') || want('resources')) ? await typeTallies(query, orgId, envIds) : [];
  const ssl = envs.length > 0 && want('ssl') ? await sslSections(query, orgId, envs, input.nowMs) : new Map<string, SslSection>();
  const alerts = envs.length > 0 && want('alerts') ? await alertSections(query, orgId, envIds, input.slotAtMs) : new Map<string, AlertsSection>();
  const digestEnvs: EnvDigest[] = envs.map((env) => ({
    envId: env.id,
    name: env.name,
    ...(want('services') ? { services: sectionTally(tallies, env.id, policy.sectionTypes.services) } : {}),
    ...(want('infrastructure') ? { infrastructure: sectionTally(tallies, env.id, policy.sectionTypes.infrastructure) } : {}),
    ...(want('resources') ? { resources: sectionTally(tallies, env.id, policy.sectionTypes.resources) } : {}),
    ...(want('ssl') ? { ssl: ssl.get(env.id) ?? { total: 0, attention: 0, entries: [] } } : {}),
    ...(want('alerts') ? { alerts: alerts.get(env.id) ?? { total: 0, critical: 0, open: 0 } } : {}),
  }));
  const slo = await sloWarnings(query, orgId, input.minEvents, input.nowMs, DIGEST_MAX_SLO_WARNINGS);
  return { envs: digestEnvs, moreEnvs: more, sloWarnings: slo.warnings, moreSloWarnings: slo.more };
}
