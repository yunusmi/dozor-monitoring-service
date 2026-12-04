import type { AuditFilters, AuditItem, AuditMember, AuditPageData, AuditSource } from './source';
import { PAGE_SIZE } from './source';
import { FAKE_SNAPSHOT } from '../../app/session/fake';

export interface FakeAudit extends AuditSource {
  readonly calls: { filters: AuditFilters; cursor: string | null }[];
}

export interface FakeAuditOptions {
  entries?: readonly AuditItem[];
  members?: readonly AuditMember[];
  now?: () => number;
  pageSize?: number;
  /** Called before every call ('list' | 'members'); returning an error makes the call fail with it. */
  fail?: (call: 'list' | 'members') => Error | null;
}

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const ago = (hours: number): string => new Date(NOW - hours * 3_600_000).toISOString();

export const U_YOU = uuid(1);
export const U_ALEX = uuid(2);
export const U_GONE = uuid(99);
/** The ids come from the demo session (app/session/fake.ts), the one source: its first company's production and staging. */
function demoEnv(key: string): string {
  const env = FAKE_SNAPSHOT.companies[0]?.environments.find((e) => e.key === key);
  if (env === undefined) throw new Error(`the demo session has no ${key} environment`);
  return env.id;
}
export const ENV_PROD = demoEnv('production');
export const ENV_STAGING = demoEnv('staging');

const member = (id: string, name: string, role: string): AuditMember => ({ user_id: id, email: `${name.length}@padelapp.club`, name, role, env_scope: null, teams: [] });
export const SAMPLE_MEMBERS: readonly AuditMember[] = [member(U_YOU, 'Вы', 'owner'), member(U_ALEX, 'Алексей Кузнецов', 'admin')];

const entry = (n: number, hours: number, actor: Partial<AuditItem>, rest: Partial<AuditItem>): AuditItem => ({
  id: uuid(1000 + n),
  actor_type: 'user',
  actor_id: U_YOU,
  action: 'service.update',
  object_type: 'service',
  object_id: null,
  env_id: ENV_PROD,
  diff: null,
  source: 'web',
  at: ago(hours),
  ...actor,
  ...rest,
});

export const SAMPLE_ENTRIES: readonly AuditItem[] = [
  entry(1, 1, {}, { action: 'check.create', object_type: 'check', object_id: 'GET /push-api/health', diff: { expect: 'status=200' } }),
  entry(2, 2, { actor_id: U_ALEX }, { action: 'alert_rule.update', object_type: 'alert_rule', diff: { 'disk.warning': '80% -> 85%' } }),
  entry(3, 9, { actor_id: U_ALEX }, { action: 'incident.ack', object_type: 'incident', source: 'push' }),
  entry(4, 20, { actor_type: 'token', actor_id: uuid(50) }, { action: 'service.create', env_id: ENV_STAGING, source: 'api' }),
  entry(5, 30, { actor_id: U_GONE }, { action: 'schedule.update', object_type: 'schedule', source: 'telegram' }),
  entry(6, 40, { actor_type: 'system', actor_id: null }, { action: 'incident.resolve', object_type: 'incident', source: 'system' }),
];

/** Stand-in for the missing server (tests, the demo mode): filters like the real one would. */
export function createFakeAuditSource(options: FakeAuditOptions = {}): FakeAudit {
  const entries = options.entries ?? SAMPLE_ENTRIES;
  const members = options.members ?? SAMPLE_MEMBERS;
  const now = options.now ?? ((): number => NOW);
  const size = options.pageSize ?? PAGE_SIZE;
  const calls: FakeAudit['calls'] = [];
  const check = (call: 'list' | 'members'): Promise<void> => {
    const failure = options.fail?.(call) ?? null;
    return failure === null ? Promise.resolve() : Promise.reject(failure);
  };
  return {
    calls,
    async list(filters, cursor): Promise<AuditPageData> {
      calls.push({ filters, cursor });
      await check('list');
      const from = now() - filters.days * 86_400_000;
      const object = filters.object.trim().toLowerCase();
      const rows = entries.filter(
        (e) =>
          Date.parse(e.at) >= from &&
          (filters.actor === null || e.actor_id === filters.actor) &&
          (filters.env === null || e.env_id === filters.env) &&
          (object === '' || e.object_type.toLowerCase().includes(object) || (e.object_id ?? '').toLowerCase().includes(object)),
      );
      const start = cursor === null ? 0 : Number(cursor);
      const end = start + size;
      return { items: rows.slice(start, end), next: end < rows.length ? String(end) : null };
    },
    async listMembers() { await check('members'); return members; },
  };
}
