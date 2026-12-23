import { describe, expect, it } from 'vitest';
import type { AppDatabase, SystemDatabase } from '@dozor/database/client';
import { AI_ENV, aiSettingsFromEnv, createProviders } from '@dozor/contracts/incidents/ai';
import { loadConfig } from '../config.ts';
import { AiSummaries, isDue, startAiSummaries } from './summaries.ts';

const NOW = Date.parse('2026-12-23T12:00:00.000Z');
const summary = (eventsAt: string | null) => ({ happening: 'h', cause: null, actions: [], sources: [], provider: 'fake', model: 'm', updated_at: '2026-12-23T11:00:00.000Z', events_at: eventsAt });

describe('isDue', () => {
  it('is due without a summary, and when an event is newer than the summary', () => {
    expect(isDue(null, null, NOW, 60_000)).toBe(true);
    expect(isDue({ summary: summary('2026-12-23T11:00:00.000Z') }, new Date('2026-12-23T11:00:00.001Z'), NOW, 60_000)).toBe(true);
    expect(isDue({ summary: summary(null) }, '2026-12-23T11:00:00.000Z', NOW, 60_000)).toBe(true);
  });
  it('is not due when nothing is newer, or when the last attempt is younger than the interval (exactly at it: due)', () => {
    expect(isDue({ summary: summary('2026-12-23T11:00:00.000Z') }, new Date('2026-12-23T11:00:00.000Z'), NOW, 60_000)).toBe(false);
    expect(isDue({ summary: summary('2026-12-23T11:00:00.000Z') }, null, NOW, 60_000)).toBe(false);
    expect(isDue({ summary_try_ms: NOW - 59_999 }, null, NOW, 60_000)).toBe(false);
    expect(isDue({ summary_try_ms: NOW - 60_000 }, null, NOW, 60_000)).toBe(true);
  });
  it('reads malformed stamps and instants as missing (never blocks for ever)', () => {
    expect(isDue({ summary_try_ms: 'soon' }, null, NOW, 60_000)).toBe(true);
    expect(isDue({ summary_try_ms: NOW + 3_600_000 }, null, NOW, 60_000)).toBe(true);
    // a claim a moment "ahead" (another transaction's start time) still blocks
    expect(isDue({ summary_try_ms: NOW + 30_000 }, null, NOW, 60_000)).toBe(false);
    expect(isDue({ summary_try_ms: Number.NaN }, null, NOW, 60_000)).toBe(true);
    expect(isDue({ summary: summary('2026-12-23T11:00:00.000Z') }, 'not a time', NOW, 60_000)).toBe(false);
  });
});

describe('startAiSummaries', () => {
  const never = new Proxy({}, { get: () => () => Promise.reject(new Error('no database in this test')) });
  const deps = (env: Record<string, string>, warnings: unknown[]) => ({
    system: never as SystemDatabase<unknown>,
    app: never as AppDatabase<unknown>,
    logger: { info: () => undefined, warn: (event: string, fields?: unknown) => warnings.push([event, fields]), error: () => undefined },
    settings: aiSettingsFromEnv(env),
  });
  it('starts nothing without keys', () => {
    const warnings: unknown[] = [];
    expect(startAiSummaries(deps({}, warnings))).toBeNull();
    expect(warnings).toEqual([]);
  });
  it('names a variable set wrong, never its value', () => {
    const warnings: unknown[] = [];
    expect(startAiSummaries(deps({ [AI_ENV.yandexKey]: 'SECRET-VALUE' }, warnings))).toBeNull();
    expect(JSON.stringify(warnings)).toContain(AI_ENV.yandexFolder);
    expect(JSON.stringify(warnings)).not.toContain('SECRET-VALUE');
  });
  it('starts and stops the sweep when a region has a provider', async () => {
    const running = startAiSummaries({ ...deps({ [AI_ENV.anthropicKey]: 'k' }, []), tickMs: 60_000 });
    expect(running).not.toBeNull();
    await running?.stop();
  });
});

describe('AiSummaries: fair between companies', () => {
  const org = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
  const ORGS = [1, 2, 3, 4].map(org);
  /** A fake of both databases: every company has `open` stale incidents; records the company of every claim (one claim, one ask). */
  function harness(open: number) {
    const claims: string[] = [];
    const cursors: unknown[] = [];
    const system = {
      system: (fn: (s: { query: (sql: string, values: unknown[]) => Promise<Record<string, unknown>[]> }) => Promise<unknown>) =>
        fn({
          query: (_sql, values) => {
            cursors.push(values[0]);
            const after = String(values[0]);
            return Promise.resolve(ORGS.filter((o) => o > after).slice(0, Number(values[1])).map((id) => ({ org_id: id })));
          },
        }),
    };
    const route = (orgId: string, sql: string): Record<string, unknown>[] => {
      if (sql.includes('FROM orgs')) return [{ region: 'eu', ai_enabled: true }];
      if (sql.includes('last_event_at')) return Array.from({ length: open }, (_, i) => ({ id: `${orgId}-${String(i)}`, ai_summary: null, last_event_at: null }));
      if (sql.includes('RETURNING ai_summary')) {
        claims.push(orgId);
        return [{ stamp: '1' }];
      }
      if (sql.includes('FROM incidents i')) return [{ number: 1, kind: 'check', title: 't', severity: 'critical', status: 'triggered', started_at: new Date(NOW) }];
      if (sql.startsWith('UPDATE incidents')) return [{ id: 'x' }];
      return [];
    };
    const app = {
      tenant: (orgId: string, _o: unknown, fn: (s: { query: (sql: string) => Promise<Record<string, unknown>[]> }) => Promise<unknown>) =>
        fn({ query: (sql) => Promise.resolve(route(orgId, sql)) }),
    };
    const summaries = new AiSummaries({
      system: system as unknown as SystemDatabase<unknown>,
      app: app as unknown as AppDatabase<unknown>,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      providers: createProviders({ ru: null, eu: { kind: 'fake' } }, () => Promise.reject(new Error('no network in this test'))),
      now: () => NOW,
      asksPerTick: 5,
      asksPerCompany: 2,
      companiesPerTick: 3,
    });
    return { summaries, claims, cursors };
  }

  it('asks at most asksPerCompany for one company, and the next pass goes on after the last company served', async () => {
    const h = harness(10);
    const first = await h.summaries.tick();
    // 5 asks a pass, 2 a company: companies 1, 2 and one ask of 3; a company with 10 stale incidents never takes the whole pass
    expect(h.claims).toEqual([ORGS[0], ORGS[0], ORGS[1], ORGS[1], ORGS[2]]);
    expect(first).toMatchObject({ companies: 3, asked: 5 });
    h.claims.length = 0;
    await h.summaries.tick();
    // after company 3 (the last served): company 4, then the end of the list
    expect(h.cursors[1]).toBe(ORGS[2]);
    expect(h.claims).toEqual([ORGS[3], ORGS[3]]);
    h.claims.length = 0;
    await h.summaries.tick();
    // the end of the list was reached: the next pass starts from the beginning again
    expect(h.cursors[2]).toBe('00000000-0000-0000-0000-000000000000');
    expect(h.claims[0]).toBe(ORGS[0]);
  });

  it('a full page walked to its end goes on after its last company', async () => {
    const h = harness(1);
    await h.summaries.tick();
    expect(h.claims).toEqual([ORGS[0], ORGS[1], ORGS[2]]);
    await h.summaries.tick();
    expect(h.cursors[1]).toBe(ORGS[2]);
    expect(h.claims.slice(3)).toEqual([ORGS[3]]);
  });
});

describe('loadConfig: the AI settings (T-082)', () => {
  const env = {
    DATABASE_URL: 'postgresql://dozor_app:secret-app@127.0.0.1:54329/dozor',
    DATABASE_SYSTEM_URL: 'postgresql://dozor_system:secret-system@127.0.0.1:54329/dozor',
    AMQP_URL: 'amqp://user:secret-rabbit@127.0.0.1:56729/vhost',
    REDIS_URL: 'redis://:secret-redis@127.0.0.1:63799',
    WORKER_NOTIFIER: 'off',
  };
  it('reads the providers of the regions; none set: AI off, not a start error', () => {
    expect(loadConfig(env).ai).toEqual({ ru: null, eu: null, problems: [] });
    const ai = loadConfig({ ...env, [AI_ENV.anthropicKey]: 'sk-1', [AI_ENV.yandexKey]: 'yk', [AI_ENV.yandexFolder]: 'b1g' }).ai;
    expect(ai?.eu).toMatchObject({ kind: 'claude', model: 'claude-opus-5-5' });
    expect(ai?.ru).toMatchObject({ kind: 'yandex', folderId: 'b1g' });
  });
  it('a variable set wrong is ignored and named, never a start error; the fake never in production', () => {
    const ai = loadConfig({ ...env, [AI_ENV.anthropicKey]: 'sk-1', [AI_ENV.anthropicBaseUrl]: 'http://plain.example', NODE_ENV: 'production', CLOUD_PROBE_DENY_CIDRS: '203.0.113.0/24', [AI_ENV.fake]: 'on' }).ai;
    expect(ai?.eu).toBeNull();
    expect(ai?.problems).toEqual(expect.arrayContaining([AI_ENV.anthropicBaseUrl, AI_ENV.fake]));
  });
});
