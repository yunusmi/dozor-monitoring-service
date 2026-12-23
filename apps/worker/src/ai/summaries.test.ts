import { describe, expect, it } from 'vitest';
import type { AppDatabase, SystemDatabase } from '@dozor/database/client';
import { AI_ENV } from '@dozor/contracts/incidents/ai';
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
    env,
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
