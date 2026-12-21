// Pure parts of the channel routes of T-345: reading the delivery counters, their answer, the refusal of a deletion, and the runner of
// the test of every channel (order, concurrency, deadline, a probe that throws or ignores the abort), and the reading of the channels that
// name a secret (T-370).
import { describe, expect, it } from 'vitest';
import { TEST_CAPS, TEST_ERRORS, TEST_TIMEOUT_MS, type TestResult } from './channel-test.ts';
import { CHANNEL_DELETE, DELIVERY_STATS, deliveryReadOf, deliveryStatsAnswer, MAX_NAMED_POLICIES, policiesRefusal, routesRefusal } from './channels-store.ts';
import { runChannelTests, TEST_ALL, TEST_ALL_CAPS, TEST_ALL_FAILED, testAllAnswer, type ChannelProbe } from './channels-test-all.ts';
import { channelsNamingSecret, StoredDataError, type Tenant } from './store.ts';

const C1 = '0190a5b0-0000-7000-8000-000000000001';
const C2 = '0190a5b0-0000-7000-8000-000000000002';
const C3 = '0190a5b0-0000-7000-8000-000000000003';
const SINCE = '2030-01-06T10:00:00.000Z';
const meta = (scanned: number | string, oldest: string | null = '2030-01-05T00:00:00.000Z') => ({ since: SINCE, scanned, oldest });
const row = (target: string | null, queued: unknown, expired: unknown, errors: unknown, scanned: number | string = 10) => ({ ...meta(scanned), target, queued, expired, errors });

describe('delivery counters: reading the statement', () => {
  it('counts by channel and keeps the deliveries to personal contacts apart (target null); ids are compared in lower case', () => {
    const read = deliveryReadOf([row(C1.toUpperCase(), '1', '2', '3'), row(null, 4, 0, 1), row(C2, '0', '1', '0')], 100);
    expect(read.since.toISOString()).toBe(SINCE);
    expect(read.truncated).toBe(false);
    expect(read.byTarget.get(C1)).toEqual({ queued: 1, expired: 2, errors: 3 });
    expect(read.byTarget.get(null)).toEqual({ queued: 4, expired: 0, errors: 1 });
    expect(read.byTarget.get(C2)).toEqual({ queued: 0, expired: 1, errors: 0 });
  });

  it('two rows of one channel in different case add up', () => {
    const read = deliveryReadOf([row(C1, '1', '0', '0'), row(C1.toUpperCase(), '2', '0', '1')], 100);
    expect(read.byTarget.get(C1)).toEqual({ queued: 3, expired: 0, errors: 1 });
  });

  it('a window with no delivery: the one row of the LEFT JOIN has no counts and gives none', () => {
    const read = deliveryReadOf([{ ...meta(0, null), target: null, queued: null, expired: null, errors: null }], 100);
    expect(read.byTarget.size).toBe(0);
    expect(read.truncated).toBe(false);
  });

  it('truncated exactly when every allowed row was read and the oldest of them is still inside the window', () => {
    // fewer rows than the bound: the whole outbox of the company was read
    expect(deliveryReadOf([row(C1, '1', '0', '0', 99)], 100).truncated).toBe(false);
    // the bound was reached and the oldest row read starts the window exactly: the window may hold more
    expect(deliveryReadOf([{ ...meta(100, SINCE), target: C1, queued: '1', expired: '0', errors: '0' }], 100).truncated).toBe(true);
    // the bound was reached but the oldest row read is older than the window: the window was read whole
    expect(deliveryReadOf([{ ...meta(100, '2030-01-06T09:59:59.999Z'), target: C1, queued: '1', expired: '0', errors: '0' }], 100).truncated).toBe(false);
  });

  it('a malformed count, time or target fails closed (StoredDataError), never a NaN or a negative number in the answer', () => {
    for (const bad of ['-1', '1e3', '1.5', '', 'NaN', Number.NaN, -1, 1.5, true, {}]) {
      expect(() => deliveryReadOf([row(C1, bad, '0', '0')], 100), JSON.stringify(bad)).toThrow(StoredDataError);
    }
    expect(() => deliveryReadOf([{ ...row(C1, '1', '0', '0'), since: 'not a time' }], 100)).toThrow(StoredDataError);
    expect(() => deliveryReadOf([row(C1, '1', '0', '0', 'x')], 100)).toThrow(StoredDataError);
    expect(() => deliveryReadOf([row(C1, '1', '0', '0', '5'), { ...row(null, '1', '0', '0'), target: 42 }], 100)).toThrow(StoredDataError);
    expect(() => deliveryReadOf([], 100)).toThrow(StoredDataError);
  });

  it('the answer: one entry per listed channel, zeros for a channel without deliveries; totals over every delivery of the window', () => {
    const read = deliveryReadOf([row(C1, '1', '2', '0'), row(null, '1', '0', '1'), row(C3, '5', '0', '0')], 100);
    // C3 is a channel that was deleted since: counted in the totals, not listed
    expect(deliveryStatsAnswer(read, [C1, C2.toUpperCase()], 24)).toEqual({
      window_hours: 24,
      since: SINCE,
      truncated: false,
      totals: { queued: 7, expired: 2, errors: 1 },
      channels: [
        { channel_id: C1, queued: 1, expired: 2, errors: 0 },
        { channel_id: C2.toUpperCase(), queued: 0, expired: 0, errors: 0 },
      ],
    });
  });

  it('the parameters: 24 hours (the G3 label) and a bounded read', () => {
    expect(DELIVERY_STATS).toEqual({ windowHours: 24, scanRows: 20_000 });
    expect(Object.isFrozen(DELIVERY_STATS)).toBe(true);
  });
});

describe('deletion of a channel', () => {
  it('routes go with the channel (the foreign key cascades); policies are refused (INTERIM)', () => {
    expect(CHANNEL_DELETE).toEqual({ routes: 'detach', policies: 'refuse' });
  });

  it('a refusal names the policies, and how many more there are', () => {
    const named = Array.from({ length: MAX_NAMED_POLICIES }, (_, i) => ({ id: String(i), name: `P${String(i)}` }));
    expect(policiesRefusal(named.slice(0, 1), 1)).toBe('escalation policies send to this channel: "P0"; remove it from their steps first');
    expect(policiesRefusal(named, 8)).toBe('escalation policies send to this channel: "P0", "P1", "P2", "P3", "P4" and 3 more; remove it from their steps first');
    expect(routesRefusal(['critical', 'warning'])).toContain('critical, warning');
  });
});

describe('test of every channel: the runner', () => {
  const ok = (id: string): ChannelProbe => ({ channelId: id, run: () => Promise.resolve({ ok: true, error: null }) });
  const options = { concurrency: 2, deadlineMs: 5_000, onFault: () => undefined };

  it('answers one outcome per probe in their order, whatever order they end in', async () => {
    const slow: ChannelProbe = { channelId: C1, run: () => new Promise<TestResult>((resolve) => setTimeout(() => resolve({ ok: false, error: 'late' }), 30)) };
    const out = await runChannelTests([slow, ok(C2), ok(C3)], new AbortController().signal, options);
    expect(out).toEqual([
      { channel_id: C1, ok: false, error: 'late' },
      { channel_id: C2, ok: true, error: null },
      { channel_id: C3, ok: true, error: null },
    ]);
  });

  it('never runs more than `concurrency` probes at once', async () => {
    let running = 0;
    let most = 0;
    const probe = (id: string): ChannelProbe => ({
      channelId: id,
      run: async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        return { ok: true, error: null };
      },
    });
    const probes = Array.from({ length: 9 }, (_, i) => probe(String(i)));
    const out = await runChannelTests(probes, new AbortController().signal, { ...options, concurrency: 3 });
    expect(most).toBe(3);
    expect(out.every((o) => o.ok)).toBe(true);
  });

  it('at the deadline a running probe answers timedOut at once, even one that ignores the abort; one not started is not started', async () => {
    const started: string[] = [];
    const hanging = (id: string): ChannelProbe => ({
      channelId: id,
      run: () => {
        started.push(id);
        return new Promise<TestResult>(() => undefined);
      },
    });
    const pending = runChannelTests([hanging(C1), hanging(C2), hanging(C3)], new AbortController().signal, { ...options, concurrency: 2, deadlineMs: 50 });
    const out = await pending;
    expect(out.map((o) => o.error)).toEqual([TEST_ERRORS.timedOut, TEST_ERRORS.timedOut, TEST_ERRORS.timedOut]);
    expect(started).toEqual([C1, C2]);
  });

  it('an abort from outside (the request ended) stops it the same way', async () => {
    const controller = new AbortController();
    const probes: ChannelProbe[] = [{ channelId: C1, run: () => new Promise<TestResult>(() => undefined) }, ok(C2)];
    const pending = runChannelTests(probes, controller.signal, { ...options, concurrency: 1 });
    controller.abort();
    expect(await pending).toEqual([
      { channel_id: C1, ok: false, error: TEST_ERRORS.timedOut },
      { channel_id: C2, ok: false, error: TEST_ERRORS.timedOut },
    ]);
  });

  it('a probe that throws answers TEST_ALL_FAILED and tells the class of the error only; the others still run', async () => {
    const faults: [string, string][] = [];
    const thrower: ChannelProbe = { channelId: C1, run: () => Promise.reject(new TypeError('secret value 123 leaked into a message')) };
    const out = await runChannelTests([thrower, ok(C2)], new AbortController().signal, { ...options, onFault: (id, cls) => faults.push([id, cls]) });
    expect(out).toEqual([
      { channel_id: C1, ok: false, error: TEST_ALL_FAILED },
      { channel_id: C2, ok: true, error: null },
    ]);
    expect(faults).toEqual([[C1, 'TypeError']]);
  });

  it('no probes: an empty answer; bad options are refused', async () => {
    expect(await runChannelTests([], new AbortController().signal, options)).toEqual([]);
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expect(runChannelTests([ok(C1)], new AbortController().signal, { ...options, concurrency: bad })).rejects.toThrow(RangeError);
      await expect(runChannelTests([ok(C1)], new AbortController().signal, { ...options, deadlineMs: bad })).rejects.toThrow(RangeError);
    }
  });

  it('the caps: the same kind and limits as one test (they share slots), a deadline that fits the slot and the 60 s bound', () => {
    expect(TEST_ALL_CAPS).toEqual({ ...TEST_CAPS, timeoutMs: TEST_ALL.deadlineMs + 1_000 });
    expect(TEST_ALL.deadlineMs).toBe(Math.ceil(TEST_ALL.maxChannels / TEST_ALL.concurrency) * TEST_TIMEOUT_MS);
    expect(TEST_ALL_CAPS.timeoutMs).toBeLessThanOrEqual(60_000);
    expect(testAllAnswer([{ channel_id: C1, ok: true, error: null }], 3)).toEqual({ results: [{ channel_id: C1, ok: true, error: null }], not_tested: 3 });
  });
});

describe('the channels that name a secret (T-370, for the secrets module)', () => {
  const tenantAnswering = (rows: readonly Record<string, unknown>[]) => {
    const seen: { sql: string; params: readonly unknown[] }[] = [];
    const tenant = {
      orgId: 'org-1',
      query: (sql: string, params: readonly unknown[]) => {
        seen.push({ sql, params });
        return Promise.resolve(rows);
      },
    } as unknown as Tenant;
    return { tenant, seen };
  };
  const hit = (id: string, name: unknown, type: string, webhooks: unknown, telegrams: unknown) => ({ id, name, type, webhooks, telegrams });

  it('reads ids, names and kinds of the first rows and the totals of the window; nothing found is none of each', async () => {
    const t = tenantAnswering([hit(C1, 'Hook', 'webhook', '1', '6'), hit(C2, 'Bot', 'telegram', '1', '6')]);
    expect(await channelsNamingSecret(t.tenant, 'shared-bot', 2)).toEqual({
      named: [
        { id: C1, name: 'Hook', type: 'webhook' },
        { id: C2, name: 'Bot', type: 'telegram' },
      ],
      webhooks: 1,
      telegrams: 6,
    });
    expect(t.seen).toHaveLength(1);
    expect(t.seen[0]?.params).toEqual(['org-1', 'shared-bot', 2]);
    // both places, each only on its own type, never the config in the answer
    expect(t.seen[0]?.sql).toContain("type = 'webhook' AND config -> 'hmac_secret' ->> 'secret' = $2");
    expect(t.seen[0]?.sql).toContain("type = 'telegram' AND config -> 'bot_token' ->> 'secret' = $2");
    expect(t.seen[0]?.sql.split('FROM')[0]).not.toContain('config');
    expect(await channelsNamingSecret(tenantAnswering([]).tenant, 'x', 5)).toEqual({ named: [], webhooks: 0, telegrams: 0 });
  });

  it('fails closed: a count that is not a count, another kind of channel, totals below the rows, a bad limit', async () => {
    for (const [webhooks, telegrams] of [['x', '0'], ['0', null], [-1, 1], [1.5, 0], ['1e3', '0'], [undefined, '1']]) {
      await expect(channelsNamingSecret(tenantAnswering([hit(C1, 'Bot', 'telegram', webhooks, telegrams)]).tenant, 'x', 5)).rejects.toThrow(StoredDataError);
    }
    await expect(channelsNamingSecret(tenantAnswering([hit(C1, 'Mail', 'email', '0', '1')]).tenant, 'x', 5)).rejects.toThrow(StoredDataError);
    await expect(channelsNamingSecret(tenantAnswering([hit(C1, 'Bot', 'telegram', '0', '0')]).tenant, 'x', 5)).rejects.toThrow(StoredDataError);
    await expect(channelsNamingSecret(tenantAnswering([hit(C1, 7, 'telegram', '0', '1')]).tenant, 'x', 5)).rejects.toThrow(StoredDataError);
    for (const limit of [0, -1, 1.5, Number.NaN]) await expect(channelsNamingSecret(tenantAnswering([]).tenant, 'x', limit)).rejects.toThrow(RangeError);
  });
});
