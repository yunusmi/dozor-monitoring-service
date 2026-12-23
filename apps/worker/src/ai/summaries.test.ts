import { describe, expect, it } from 'vitest';
import type { AppDatabase, SystemDatabase } from '@dozor/database/client';
import { AI_ENV, aiSettingsFromEnv } from '@dozor/contracts/incidents/ai';
import { loadConfig } from '../config.ts';
import { isDue, startAiSummaries } from './summaries.ts';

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
