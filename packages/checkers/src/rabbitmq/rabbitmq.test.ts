import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentToServer } from '@dozor/contracts/agent-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Dial } from '../data-shared/index.ts';
import { contractSample } from '../data-shared/testing/contract-samples.ts';
import { httpResponse } from '../data-shared/testing/hostile-cases.ts';
import { rawServer, runChild, settled, type RawServer } from '../data-shared/testing/harness.ts';
import { RABBIT_OPTIONS } from '../data-shared/testing/options.ts';
import { brokenCaSecrets } from '../data-shared/testing/broken-ca.ts';
import { testPki } from '../data-shared/testing/pki.ts';
import { startFakeRabbit, type FakeQueue, type FakeRabbit, type FakeRabbitOptions } from './fake-rabbit.ts';
import { HttpGuard } from './http-guard.ts';
import {
  brokerFilter,
  globMatch,
  parseRabbitConfig,
  RABBIT_CODE_SUBJECTS,
  RABBIT_NOT_A_VERDICT,
  REDACTED_NAME,
  runRabbit,
  usableState,
  type RabbitLimits,
  type RabbitPolicy,
  type RabbitResult,
  type RabbitRunOptions,
  type RabbitSecrets,
  type RabbitState,
} from './index.ts';

const PASSWORD = 'rab-Sup3rSecret!';
const secrets: RabbitSecrets = { auth: `monitor:${PASSWORD}` };
const loopback: Dial = () => Promise.resolve({ ok: true, address: '127.0.0.1' });
const LIMITS: RabbitLimits = RABBIT_OPTIONS.limits;
const POLICY: RabbitPolicy = RABBIT_OPTIONS.policy;

const T0 = 1_800_000_000_000;
let now = T0;
const clock = { now: () => now };

function opts(extra: Partial<RabbitRunOptions> = {}): RabbitRunOptions {
  return { ...RABBIT_OPTIONS, clock, dial: loopback, timeoutMs: 5000, ...extra };
}

function cfg(port: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { mgmt_url: `http://127.0.0.1:${port}`, auth: { secret: 'rmq' }, vhost: '/', ...extra };
}

const closers: (() => Promise<void>)[] = [];
async function fake(options: FakeRabbitOptions = {}): Promise<FakeRabbit> {
  const s = await startFakeRabbit(options);
  closers.push(() => s.close());
  return s;
}
// Answers the health request properly and the queue request with these bytes.
async function raw(answer: Buffer, then: 'end' | 'reset' = 'end'): Promise<RawServer> {
  let connection = 0;
  const s = await rawServer((socket) => {
    connection += 1;
    const queues = connection === 2;
    socket.once('data', () => {
      if (!queues) socket.end(httpResponse('{"status":"ok"}'));
      else if (then === 'end') socket.end(answer);
      else socket.write(answer, () => setTimeout(() => socket.resetAndDestroy(), 30));
    });
  });
  closers.push(() => s.close());
  return s;
}
afterEach(async () => {
  now = T0;
  vi.unstubAllEnvs();
  await Promise.all(closers.splice(0).map((close) => close()));
});

// A complete page without queues, as the real broker sends it (RabbitMQ 4.1).
const EMPTY_PAGE = '{"filtered_count":0,"item_count":0,"items":[],"page":1,"page_count":0,"page_size":101,"total_count":0}';

const q = (name: string, ready: number, consumers: number): FakeQueue => ({ name, messages_ready: ready, consumers });

describe('rabbitmq checker', () => {
  it('asks for the health of the node and for the queues of the vhost, nothing else', async () => {
    const s = await fake({ queues: [q('a', 5, 1), q('b', 7, 2)] });
    const r = await runRabbit(cfg(s.port), secrets, opts());
    expect(r.error).toBeNull();
    expect(r.payload).toEqual({
      node_ok: true,
      vhost: '/',
      tls_verified: null,
      queues_matched: 2,
      queues_without_stats: 0,
      messages_ready_total: 12,
      messages_ready_max: 7,
      over_ready: [],
      queues_over_ready: 0,
      without_consumers: [],
      queues_without_consumers_too_long: 0,
      timers_discarded: 0,
      violations: [],
    });
    expect(s.requests.map((x) => `${x.method} ${x.url}`)).toEqual([
      'GET /api/health/checks/alarms',
      'GET /api/queues/%2F?page=1&page_size=101&columns=name%2Cmessages_ready%2Cconsumers',
    ]);
    for (const request of s.requests) {
      expect(request.authorization).toBe(`Basic ${Buffer.from(`monitor:${PASSWORD}`).toString('base64')}`);
      expect(request.headers['host']).toBe(`127.0.0.1:${s.port}`);
      expect(request.headers['accept-encoding']).toBe('identity');
    }
    await settled(() => s.open() === 0);
    expect(s.open()).toBe(0);
  });

  it('runs with the sample of the contract (https), and is refused only by the certificate', async () => {
    const s = await fake({ tls: true });
    const r = await runRabbit({ ...contractSample('rabbitmq'), mgmt_url: `https://mq.example.com:${s.port}` }, secrets, opts());
    expect(r.error?.code).toBe('tls_verify_failed');
    expect(parseRabbitConfig(contractSample('rabbitmq'))).toMatchObject({ ok: true, value: { https: true, host: 'mq.example.com', port: 15672, vhost: '/', queues: '*', max_ready: 1000, no_consumers_s: 120 } });
    const plain = await fake({ queues: [q('a', 999, 1)] });
    expect((await runRabbit({ ...contractSample('rabbitmq'), mgmt_url: `http://mq.example.com:${plain.port}` }, secrets, opts())).ok).toBe(true);
    expect(plain.requests[0]?.headers['host']).toBe(`mq.example.com:${plain.port}`);
  });

  it('gives a result the contract accepts as it is stored', async () => {
    const s = await fake({ queues: [q('имя', 5000, 0), q('a\u0000b\ud800', 5000, 0)] });
    const id = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
    for (const r of [await runRabbit(cfg(s.port), secrets, opts()), await runRabbit(cfg(1), secrets, opts())]) {
      const message = { type: 'result', check_id: id, env_id: id, ok: r.ok, latency_ms: r.latency_ms, error: r.error?.code ?? null, payload: r.payload };
      expect(AgentToServer.safeParse(message).success).toBe(true);
    }
  });

  it('uses the base path of the management URL', async () => {
    const s = await fake();
    await runRabbit(cfg(s.port, { mgmt_url: `http://127.0.0.1:${s.port}/rabbit/../mq//` }), secrets, opts());
    expect(s.requests[0]?.url).toBe('/mq/api/health/checks/alarms');
  });

  describe('vhost', () => {
    it.each([
      ['/', '%2F'],
      ['team/a b%?#', 'team%2Fa%20b%25%3F%23'],
      ['..%2f', '..%252f'],
      ['%2e%2e', '%252e%252e'],
      ['...', '...'],
      ['имя', '%D0%B8%D0%BC%D1%8F'],
    ])('%j is one segment of the path', async (vhost, encoded) => {
      const s = await fake();
      expect((await runRabbit(cfg(s.port, { vhost }), secrets, opts())).ok).toBe(true);
      expect(s.requests[1]?.url.split('?')[0]).toBe(`/api/queues/${encoded}`);
    });

    it.each(['', '.', '..', 'a\nb', 'a\rb', '\u007f'])('%j is refused before a connection: it would leave the path or the vhost', async (vhost) => {
      const s = await fake();
      const r = await runRabbit(cfg(s.port, { vhost }), secrets, opts());
      expect(r.error?.code).toBe('config_invalid');
      expect(r.error?.params['field']).toBe('vhost');
      expect(s.requests).toHaveLength(0);
    });
  });

  describe('queue mask', () => {
    it('is applied on the answer, whatever the broker returned', async () => {
      const s = await fake({ queues: [q('orders.new', 1, 1), q('orders.old', 1, 1), q('billing', 999_999, 1)] });
      const r = await runRabbit(cfg(s.port, { queues: 'orders.*' }), secrets, opts());
      expect(r.ok).toBe(true);
      expect(r.payload?.queues_matched).toBe(2);
      const url = new URL(`http://x${s.requests[1]?.url ?? ''}`);
      expect(url.searchParams.get('use_regex')).toBe('true');
      expect(url.searchParams.get('name')).toBe('^orders\\.');
    });

    it.each([
      ['*', 'anything', true],
      ['*', '', true],
      ['a?c', 'abc', true],
      ['a?c', 'ac', false],
      ['a?c', 'a😀c', true],
      ['a??c', 'a😀c', false],
      ['a*b*c', 'aXXbYYc', true],
      ['a*b*c', 'aXXbYY', false],
      ['orders', 'orders2', false],
      ['a.b', 'aXb', false],
      ['*a', 'ba', true],
      ['', '', true],
      ['', 'a', false],
    ])('%j against %j is %s', (mask, name, expected) => {
      expect(globMatch(mask, name)).toBe(expected);
    });

    it('never blows up, here or at the broker', () => {
      const started = performance.now();
      expect(globMatch(`${'*a'.repeat(120)}b`, 'a'.repeat(255))).toBe(false);
      expect(performance.now() - started).toBeLessThan(200);
      for (const mask of ['*a*a*a*a*a*b', '***', 'a*?*?*?*b', `${'?'.repeat(255)}`, '(a+)+$*', '[x]*{2}']) {
        // at most one wildcard
        expect((brokerFilter(mask) ?? '').split('[\\s\\S]*').length, mask).toBeLessThanOrEqual(2);
      }
      const parsed = parseRabbitConfig(cfg(1, { queues: 'a****b' }));
      expect(parsed.ok && parsed.value.queues).toBe('a*b');
    });

    it('the filter of the broker never hides a queue the mask includes', () => {
      const names = ['', 'a', 'ab', 'a.b', 'orders.new', 'orders', 'a\nb', 'имя', 'имя.1', 'x имя', '😀', 'a😀b', '(x)', '[x]{2}', 'a\\b', 'a/b', 'a#b', 'a-b', '$', '^a$'];
      const masks = ['*', '?', 'a*', '*b', 'a*b', 'a?b', 'orders*', 'orders.*', 'имя*', '*имя', 'имя.?', 'x *', 'a😀?', '(x)', '[x]*', 'a\\*', 'a/?', '*#b', 'a-?', '$', '^a$', '*a*', '?*', 'имя'];
      for (const mask of masks) {
        const filter = brokerFilter(mask);
        if (filter === null) continue;
        // the broker may see bytes or characters: both must let the name through
        for (const name of names) {
          if (!globMatch(mask, name)) continue;
          expect(new RegExp(filter).test(name), `${mask} ${name}`).toBe(true);
          expect(new RegExp(filter).test(Buffer.from(name, 'utf8').toString('latin1')), `${mask} ${name} bytes`).toBe(true);
        }
      }
      expect(brokerFilter('*')).toBeNull();
      expect(brokerFilter('orders.new')).toBe('^orders\\.new$');
      expect(brokerFilter('имя')).toBeNull();
      expect(brokerFilter('a*b')).toBe('^a[\\s\\S]*b$');
    });
  });

  describe('messages_ready', () => {
    it('reaching max_ready is a failure (BUSINESS_LOGIC 3), one message less is not', async () => {
      const s = await fake({ queues: [q('a', 1000, 1), q('b', 5000, 1), q('c', 999, 1)] });
      const over = await runRabbit(cfg(s.port, { max_ready: 1000 }), secrets, opts());
      expect(over.error).toEqual({ code: 'ready_exceeded', params: { queues: 2, max_ready: 1000 } });
      expect(over.payload?.over_ready).toEqual([
        { queue: 'b', messages_ready: 5000 },
        { queue: 'a', messages_ready: 1000 },
      ]);
      s.setQueues([q('a', 999, 1)]);
      expect((await runRabbit(cfg(s.port, { max_ready: 1000 }), secrets, opts())).ok).toBe(true);
    });

    it('a missing threshold is the one of DATA_MODEL, not "off"', async () => {
      const s = await fake({ queues: [q('a', 1000, 1)] });
      expect((await runRabbit(cfg(s.port), secrets, opts())).error).toEqual({ code: 'ready_exceeded', params: { queues: 1, max_ready: 1000 } });
    });

    it('limits the number of findings but still counts them', async () => {
      const s = await fake({ queues: Array.from({ length: 60 }, (_, i) => q(`q${i}`, 100 + i, 1)) });
      const r = await runRabbit(cfg(s.port, { max_ready: 10 }), secrets, opts());
      expect(r.payload?.over_ready).toHaveLength(20);
      expect(r.payload?.queues_over_ready).toBe(60);
      expect(r.payload?.over_ready[0]?.queue).toBe('q59');
    });
  });

  describe('queues without consumers', () => {
    const at = (port: number): Record<string, unknown> => cfg(port, { no_consumers_s: 120 });
    const step = async (s: FakeRabbit, state: RabbitState | null, extra: Partial<RabbitRunOptions> = {}): Promise<RabbitResult> => runRabbit(at(s.port), secrets, opts({ state, ...extra }));

    it('fails at no_consumers_s of observed time, not one millisecond before, and recovers', async () => {
      const s = await fake({ queues: [q('idle', 1, 0), q('busy', 0, 3)] });
      const first = await step(s, null);
      expect(first.ok).toBe(true);
      expect(first.state?.queues).toEqual([{ queue: expect.stringMatching(/^[0-9a-f]{32}$/) as string, since_ms: T0, seen_ms: T0 }]);
      now += 119_999;
      const before = await step(s, first.state);
      expect(before.ok).toBe(true);
      now += 1;
      const exactly = await step(s, before.state);
      expect(exactly.error).toEqual({ code: 'no_consumers', params: { queues: 1, no_consumers_s: 120 } });
      expect(exactly.payload?.without_consumers).toEqual([{ queue: 'idle', seconds: 120 }]);
      s.setQueues([q('idle', 1, 1)]);
      const healed = await step(s, exactly.state);
      expect(healed.ok).toBe(true);
      expect(healed.state?.queues).toEqual([]);
    });

    it('time nobody observed does not count', async () => {
      const s = await fake({ queues: [q('idle', 1, 0)] });
      const first = await step(s, null);
      // exactly the longest allowed pause is still an observation
      now += LIMITS.maxStateGapMs;
      const within = await step(s, first.state);
      expect(within.error?.code).toBe('no_consumers');
      // one millisecond more: the agent was away, the timer starts again
      now = T0 + LIMITS.maxStateGapMs + 1;
      const away = await step(s, first.state);
      expect(away.ok).toBe(true);
      expect(away.state?.queues[0]?.since_ms).toBe(now);
    });

    it('a broker outage in between does not count either: failed runs change nothing', async () => {
      const s = await fake({ queues: [q('idle', 1, 0)] });
      const first = await step(s, null);
      const limits = { ...LIMITS, maxStateGapMs: 60_000 };
      let state = first.state;
      for (let i = 0; i < 5; i += 1) {
        now += 30_000;
        const down = await runRabbit({ ...at(s.port), mgmt_url: 'http://127.0.0.1:1' }, secrets, opts({ state, limits }));
        expect(down.ok).toBe(false);
        expect(down.state).toEqual(first.state);
        state = down.state;
      }
      const back = await step(s, state, { limits });
      expect(back.ok).toBe(true);
      expect(back.state?.queues[0]?.since_ms).toBe(now);
    });

    it('the state belongs to one URL, vhost and mask', async () => {
      const s = await fake({ queues: [q('idle', 1, 0)] });
      const { state } = await step(s, null);
      now += 300_000;
      expect((await step(s, state)).error?.code).toBe('no_consumers');
      for (const other of [{ vhost: 'other' }, { queues: 'idle' }, { mgmt_url: `http://mq.example:${s.port}` }, { mgmt_url: `http://127.0.0.1:${s.port}/prefix` }]) {
        expect((await runRabbit({ ...at(s.port), ...other }, secrets, opts({ state }))).ok, JSON.stringify(other)).toBe(true);
      }
    });

    it('forgets queues that disappeared and keeps nothing in the module', async () => {
      const s = await fake({ queues: [q('x', 1, 0)] });
      const a = await step(s, null);
      now += 300_000;
      s.setQueues([]);
      const b = await step(s, a.state);
      expect(b.state?.queues).toEqual([]);
      s.setQueues([q('x', 1, 0)]);
      expect((await step(s, null)).ok).toBe(true);
    });

    it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])('a clock that says %s changes nothing', async (broken) => {
      const s = await fake({ queues: [q('idle', 1, 0)] });
      const { state } = await step(s, null);
      now = broken;
      const r = await step(s, state);
      expect(r.error?.code).toBe('clock_invalid');
      expect(r.state).toEqual(state);
      now = T0 + 120_000;
      expect((await step(s, r.state)).error?.code).toBe('no_consumers');
    });

    it('invalid limits, options, config and secrets give the state back', async () => {
      const state: RabbitState = { target: 'x', queues: [{ queue: 'a'.repeat(32), since_ms: 1, seen_ms: 2 }] };
      expect((await runRabbit(cfg(1), secrets, opts({ state, limits: { ...LIMITS, maxQueues: 0 } }))).state).toEqual(state);
      expect((await runRabbit(cfg(1), secrets, opts({ state, timeoutMs: 0 }))).state).toEqual(state);
      expect((await runRabbit({}, secrets, opts({ state }))).state).toEqual(state);
      expect((await runRabbit(cfg(1), {}, opts({ state }))).state).toEqual(state);
    });

    it('a broken, foreign, future or ancient state starts the timers again and hides nothing', async () => {
      const s = await fake({ queues: [q('idle', 1, 0)] });
      const { state } = await step(s, null);
      const good = state?.queues[0];
      if (state === null || good === undefined) throw new Error('no state');
      now += 1000;
      const entries: unknown[] = [
        { ...good, since_ms: Number.NaN },
        { ...good, since_ms: -1e300 },
        { ...good, since_ms: -5 },
        { ...good, seen_ms: Number.POSITIVE_INFINITY },
        { ...good, seen_ms: now + 1 },
        { ...good, since_ms: good.seen_ms + 1 },
        { ...good, queue: 'idle' },
        { ...good, queue: 5 },
        { queue: good.queue },
        null,
        'x',
      ];
      const states: unknown[] = [...entries.map((entry) => ({ ...state, queues: [entry] })), { ...state, queues: 'x' }, { ...state, target: 'y' }, 'x', 5, {}, undefined];
      for (const broken of states) {
        const r = await runRabbit({ ...at(s.port), no_consumers_s: 1 }, secrets, opts({ state: broken as never }));
        expect(r.ok, JSON.stringify(broken)).toBe(true);
        expect(r.state?.queues).toEqual([{ ...good, since_ms: now, seen_ms: now }]);
      }
      const many = { target: 't', queues: Array.from({ length: 2000 }, (_, i) => ({ queue: i.toString(16).padStart(32, '0'), since_ms: 1, seen_ms: 2 })) };
      const bounded = usableState(many, 't', 10, LIMITS);
      expect(bounded.timers.size).toBe(499);
      expect(bounded.discarded).toBe(1501);
    });

    describe('timers that were not carried on are counted', () => {
      const run = async (s: FakeRabbit, state: RabbitState | null, extra: Record<string, unknown> = {}): Promise<number | undefined> =>
        (await runRabbit({ ...at(s.port), ...extra }, secrets, opts({ state }))).payload?.timers_discarded;

      it('a gap longer than the limit: every timer is counted, at the limit none', async () => {
        const s = await fake({ queues: [q('a', 1, 0), q('b', 1, 0), q('busy', 1, 1)] });
        const { state } = await step(s, null);
        expect(state?.queues).toHaveLength(2);
        now += LIMITS.maxStateGapMs;
        expect(await run(s, state)).toBe(0);
        now += 1;
        expect(await run(s, state)).toBe(2);
      });

      it('an interval that is not shorter than the limit shows it in every run, and no_consumers never fails', async () => {
        const s = await fake({ queues: [q('idle', 1, 0)] });
        const limits = { ...LIMITS, maxStateGapMs: 30_000 };
        let state: RabbitState | null = null;
        const counts: (number | undefined)[] = [];
        for (let i = 0; i < 10; i += 1) {
          const result: RabbitResult = await step(s, state, { limits });
          expect(result.ok).toBe(true);
          counts.push(result.payload?.timers_discarded);
          state = result.state;
          now += 30_001;
        }
        expect(counts).toEqual([0, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
      });

      it('another target, a clock that went back and broken entries', async () => {
        const s = await fake({ queues: [q('idle', 1, 0)] });
        const { state } = await step(s, null);
        const good = state?.queues[0];
        if (state === null || good === undefined) throw new Error('no state');
        expect(await run(s, state, { queues: 'idle' })).toBe(1);
        expect(await run(s, { ...state, queues: [good, { ...good, queue: 'x' }, { ...good, since_ms: Number.NaN }] })).toBe(2);
        expect(await run(s, { ...state, queues: [good, good] })).toBe(1);
        now -= 1;
        expect(await run(s, state)).toBe(1);
      });

      it('a timer that ended or a queue that disappeared is not discarded, no state is zero', async () => {
        const s = await fake({ queues: [q('idle', 1, 0), q('gone', 1, 0)] });
        const { state } = await step(s, null);
        s.setQueues([q('idle', 1, 5)]);
        now += 1000;
        expect(await run(s, state)).toBe(0);
        for (const nothing of [null, undefined, 'x', 5, {}, { target: 'x' }, { queues: 'x' }]) expect(await run(s, nothing as never)).toBe(0);
      });
    });

    it('holds digests, no names', async () => {
      const s = await fake({ queues: [q('customer-name-queue', 1, 0)] });
      expect(JSON.stringify((await step(s, null)).state)).not.toContain('customer');
    });

    it('empty queues follow the policy', async () => {
      const s = await fake({ queues: [q('empty', 0, 0), q('full', 1, 0)] });
      const count = await step(s, null);
      const ignore = await step(s, null, { policy: { ...POLICY, emptyQueuesWithoutConsumers: 'ignore' } });
      expect(count.state?.queues).toHaveLength(2);
      expect(ignore.state?.queues).toHaveLength(1);
      now += 120_000;
      expect((await step(s, count.state)).error?.params['queues']).toBe(2);
      expect((await step(s, ignore.state, { policy: { ...POLICY, emptyQueuesWithoutConsumers: 'ignore' } })).payload?.without_consumers).toEqual([{ queue: 'full', seconds: 120 }]);
    });

    it('both violations are listed, ready_exceeded is the error', async () => {
      const s = await fake({ queues: [q('idle', 5000, 0)] });
      const first = await step(s, null);
      now += 200_000;
      const second = await step(s, first.state);
      expect(second.error?.code).toBe('ready_exceeded');
      expect(second.payload?.violations).toEqual(['ready_exceeded', 'no_consumers']);
      expect(second.payload?.queues_without_consumers_too_long).toBe(1);
    });
  });

  describe('queues the broker has no statistics for', () => {
    const queues: FakeQueue[] = [q('a', 5, 1), { name: 'amq.gen-new' }];

    it('are skipped and counted, or fail the check, as the policy says', async () => {
      const s = await fake({ queues });
      const skipped = await runRabbit(cfg(s.port), secrets, opts());
      expect(skipped.error).toBeNull();
      expect(skipped.payload).toMatchObject({ queues_matched: 2, queues_without_stats: 1, messages_ready_total: 5, messages_ready_max: 5 });
      const failed = await runRabbit(cfg(s.port), secrets, opts({ policy: { ...POLICY, queuesWithoutStats: 'fail' } }));
      expect(failed.error).toEqual({ code: 'stats_missing', params: { queues: 1 } });
    });

    it('half of the statistics is still used', async () => {
      const s = await fake({ queues: [{ name: 'a', messages_ready: 5000 }, { name: 'b', consumers: 0 }] });
      const r = await runRabbit(cfg(s.port), secrets, opts());
      expect(r.error?.code).toBe('ready_exceeded');
      expect(r.payload?.queues_without_stats).toBe(2);
      expect(r.state?.queues).toHaveLength(1);
    });

    it('a timer survives a run without statistics, but only within the gap', async () => {
      const s = await fake({ queues: [q('idle', 1, 0)] });
      const at = cfg(s.port, { no_consumers_s: 120 });
      const first = await runRabbit(at, secrets, opts());
      s.setQueues([{ name: 'idle' }]);
      now += 60_000;
      const blind = await runRabbit(at, secrets, opts({ state: first.state }));
      expect(blind.state).toEqual(first.state);
      s.setQueues([q('idle', 1, 0)]);
      now += 60_000;
      expect((await runRabbit(at, secrets, opts({ state: blind.state }))).error?.code).toBe('no_consumers');
      now = T0 + LIMITS.maxStateGapMs + 1;
      expect((await runRabbit(at, secrets, opts({ state: blind.state }))).ok).toBe(true);
    });
  });

  describe('failures', () => {
    it('an alarm of the broker follows the policy, the queues are still looked at', async () => {
      const s = await fake({ alarmsStatus: 503, queues: [q('a', 5000, 1)] });
      const fail = await runRabbit(cfg(s.port), secrets, opts());
      expect(fail.error).toEqual({ code: 'node_unhealthy', params: {} });
      expect(fail.payload).toMatchObject({ node_ok: false, violations: ['node_unhealthy', 'ready_exceeded'] });
      expect(JSON.stringify(fail)).not.toContain('secret-host');
      const ignore = await runRabbit(cfg(s.port), secrets, opts({ policy: { ...POLICY, brokerAlarm: 'ignore' } }));
      expect(ignore.error?.code).toBe('ready_exceeded');
      expect(ignore.payload?.node_ok).toBe(false);
    });

    it('tells wrong credentials from missing rights and echoes neither', async () => {
      const s = await fake({ user: 'monitor', password: PASSWORD });
      const r = await runRabbit(cfg(s.port), { auth: 'monitor:wrong-pass-123' }, opts());
      expect(r.error).toEqual({ code: 'auth_failed', params: {} });
      for (const text of ['wrong-pass-123', Buffer.from('monitor:wrong-pass-123').toString('base64')]) expect(JSON.stringify(r)).not.toContain(text);
      const forbidden = await fake({ queuesStatus: 403 });
      expect((await runRabbit(cfg(forbidden.port), secrets, opts())).error).toEqual({ code: 'forbidden', params: {} });
    });

    it('sends credentials as UTF-8, whatever characters they have', async () => {
      // split at the first colon: the password may hold more of them
      const s = await fake({ user: 'монитор', password: 'pä:ss"\r\n\u0001€😀' });
      expect((await runRabbit(cfg(s.port), { auth: 'монитор:pä:ss"\r\n\u0001€😀' }, opts())).error).toBeNull();
    });

    it('reports statuses and follows no redirect', async () => {
      const missing = await fake({ queuesStatus: 404 });
      expect((await runRabbit(cfg(missing.port), secrets, opts())).error?.code).toBe('vhost_not_found');
      const broken = await fake({ queuesStatus: 500 });
      expect((await runRabbit(cfg(broken.port), secrets, opts())).error).toEqual({ code: 'http_error', params: { status: 500 } });
      const health = await fake({ alarmsStatus: 404 });
      expect((await runRabbit(cfg(health.port), secrets, opts())).error).toEqual({ code: 'http_error', params: { status: 404 } });
      const target = await fake({ queues: [q('a', 1, 1)] });
      const redirecting = await fake({ queuesRedirectTo: `http://127.0.0.1:${target.port}/api/queues/%2F` });
      expect((await runRabbit(cfg(redirecting.port), secrets, opts())).error).toEqual({ code: 'http_error', params: { status: 302 } });
      expect(target.requests).toHaveLength(0);
    });

    it.each([
      ['hides every queue', { items: [], filtered_count: 50, total_count: 50, item_count: 0 }],
      ['hides one queue', { items: [{ name: 'a', messages_ready: 1, consumers: 1 }], filtered_count: 2, total_count: 2, item_count: 1 }],
      ['holds more than it says', { items: [{ name: 'a' }, { name: 'b' }], filtered_count: 1, total_count: 1 }],
      ['says nothing about its size', { items: [] }],
      ['says nothing about its size but the size of the page', { items: [], item_count: 0 }],
      ['counts the items of the page wrongly', { items: [], filtered_count: 0, total_count: 0, item_count: 1 }],
      ['has a total that contradicts the count although no filter was sent', { items: [], filtered_count: 0, total_count: 3 }],
      ['has only a total, and a wrong one', { items: [], total_count: 1 }],
      ['has a count of another type', { items: [], filtered_count: null }],
      ['has a total of another type', { items: [], filtered_count: 0, total_count: '0' }],
    ])('a page that %s is not a healthy broker', async (_name, page) => {
      const s = await fake({ queuesBody: JSON.stringify(page) });
      expect((await runRabbit(cfg(s.port), secrets, opts())).error).toEqual({ code: 'bad_response', params: {} });
    });

    it('with a filter the total counts other queues too: only the filtered count says whether the page is complete', async () => {
      const body = (page: object): Promise<FakeRabbit> => fake({ queuesBody: JSON.stringify(page) });
      const filtered = cfg(1, { queues: 'a*' });
      const run = async (page: object): Promise<string> => {
        const s = await body(page);
        return (await runRabbit({ ...filtered, mgmt_url: `http://127.0.0.1:${s.port}` }, secrets, opts())).error?.code ?? 'ok';
      };
      const items = [{ name: 'a1', messages_ready: 1, consumers: 1 }];
      expect(await run({ items, filtered_count: 1, total_count: 90, item_count: 1 })).toBe('ok');
      expect(await run({ items, filtered_count: 2, total_count: 90 })).toBe('bad_response');
      // a server that does not filter says so by its total only: nobody can tell whether the page is complete
      expect(await run({ items, total_count: 1 })).toBe('bad_response');
      // without a filter the total is enough
      const s = await body({ items, total_count: 1 });
      expect((await runRabbit(cfg(s.port), secrets, opts())).ok).toBe(true);
    });

    it('a queue that is listed twice is refused, also when the mask would not show it', async () => {
      const s = await fake({ queues: [q('a', 1, 1), q('b', 1, 1), q('a', 1, 1)] });
      expect((await runRabbit(cfg(s.port), secrets, opts())).error?.code).toBe('bad_response');
      expect((await runRabbit(cfg(s.port, { queues: 'b' }), secrets, opts())).error?.code).toBe('bad_response');
    });

    it('a bare list without counts is refused, empty or not: nobody can tell whether it is complete', async () => {
      for (const queues of [[], [q('a', 1, 1)]]) {
        const s = await fake({ queues, paginated: false });
        for (const mask of ['*', 'a*']) expect((await runRabbit(cfg(s.port, { queues: mask }), secrets, opts())).error).toEqual({ code: 'bad_response', params: {} });
      }
    });

    describe('the health answer', () => {
      const health = async (answer: Buffer, policy: RabbitPolicy = POLICY): Promise<RabbitResult> => {
        let connection = 0;
        const s = await rawServer((socket) => {
          connection += 1;
          const first = connection === 1;
          socket.once('data', () => socket.end(first ? answer : httpResponse(EMPTY_PAGE)));
        });
        closers.push(() => s.close());
        return runRabbit(cfg(s.port), secrets, opts({ policy }));
      };
      const ignoring: RabbitPolicy = { ...POLICY, brokerAlarm: 'ignore' };

      it('is the documented one', async () => {
        expect((await health(httpResponse('{"status":"ok"}'))).ok).toBe(true);
        expect((await health(httpResponse('{"status":"ok","more":1}'))).ok).toBe(true);
        const alarm = httpResponse('{"status":"failed","reason":"There are alarms in effect in the cluster","alarms":[]}', '503 Service Unavailable');
        expect((await health(alarm)).error?.code).toBe('node_unhealthy');
        const ignored = await health(alarm, ignoring);
        expect(ignored.ok).toBe(true);
        expect(ignored.payload?.node_ok).toBe(false);
      });

      it.each([
        ['204', Buffer.from('HTTP/1.1 204 No Content\r\n\r\n')],
        ['another success', httpResponse('{"status":"ok"}', '201 Created')],
        ['partial content', httpResponse('{"status":"ok"}', '206 Partial Content')],
        ['a page of html', httpResponse('<html>Welcome to the proxy</html>')],
        ['an empty body', httpResponse('')],
        ['null', httpResponse('null')],
        ['a list', httpResponse('["ok"]')],
        ['a text', httpResponse('"ok"')],
        ['no status', httpResponse('{}')],
        ['another status', httpResponse('{"status":"failed"}')],
        ['a status of another type', httpResponse('{"status":true}')],
        ['OK in capitals', httpResponse('{"status":"OK"}')],
        ['a status in __proto__', httpResponse('{"__proto__":{"status":"ok"}}')],
      ])('%s is not a healthy node', async (_name, answer) => {
        for (const policy of [POLICY, ignoring]) expect((await health(answer, policy)).error).toEqual({ code: 'bad_response', params: {} });
      });

      it.each([
        ['a page of html', 'Service Unavailable'],
        ['an empty body', ''],
        ['a status that says ok', '{"status":"ok"}'],
        ['no status', '{}'],
      ])('503 of something else (%s) is no alarm of the broker, whatever the policy is', async (_name, body) => {
        for (const policy of [POLICY, ignoring]) expect((await health(httpResponse(body, '503 Service Unavailable'), policy)).error).toEqual({ code: 'http_error', params: { status: 503 } });
      });
    });

    it('the list of queues comes with 200 only', async () => {
      for (const status of ['201 Created', '203 Non-Authoritative Information', '206 Partial Content']) {
        const s = await raw(httpResponse(EMPTY_PAGE, status));
        expect((await runRabbit(cfg(s.port), secrets, opts())).error?.code, status).toBe('bad_response');
      }
    });

    it('fails closed on a malformed queue list', async () => {
      const bodies: (string | FakeQueue[])[] = [
        'not json',
        '"just a string"',
        'null',
        '5',
        '{}',
        '{"items": "no"}',
        '{"items": null}',
        '{"items": [], "filtered_count": "1"}',
        '{"items": [], "filtered_count": -1}',
        '',
        '[null]',
        '[[]]',
        '[1]',
        [q('a', -1, 0)],
        [q('a', 1.5, 0)],
        [q('a', Number.NaN, 0)],
        [{ name: 'a', messages_ready: '5', consumers: 0 }],
        [{ name: 'a', messages_ready: 5, consumers: null }],
        [q('', 1, 1)],
        [q('x'.repeat(256), 1, 1)],
        [{ name: 7, messages_ready: 1, consumers: 1 }],
      ];
      for (const body of bodies) {
        const s = await fake(typeof body === 'string' ? { queuesBody: body } : { queues: body });
        const r = await runRabbit(cfg(s.port), secrets, opts({ policy: { ...POLICY, queuesWithoutStats: 'ignore' } }));
        expect(r.error?.code, JSON.stringify(body)).toBe('bad_response');
      }
    });

    it.each([true, false])('bounds the body, with Content-Length: %s', async (declareLength) => {
      const exact = await fake({ queuesBody: EMPTY_PAGE.padEnd(LIMITS.maxResponseBytes), declareLength });
      expect((await runRabbit(cfg(exact.port), secrets, opts())).error).toBeNull();
      const over = await fake({ queuesBody: EMPTY_PAGE.padEnd(LIMITS.maxResponseBytes + 1), declareLength });
      expect((await runRabbit(cfg(over.port), secrets, opts())).error).toEqual({ code: 'queue_list_too_large', params: { limit_bytes: LIMITS.maxResponseBytes } });
    });

    it('a declared length over the limit is refused before the body', async () => {
      const s = await raw(Buffer.from('HTTP/1.1 200 OK\r\ncontent-length: 65537\r\n\r\n'), 'end');
      expect((await runRabbit(cfg(s.port), secrets, opts())).error?.code).toBe('queue_list_too_large');
    });

    it.each([
      ['Content-Length', 'HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\n[]'],
      ['chunked', 'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2\r\n[]\r\n'],
    ])('a truncated body is never a complete one: %s', async (_name, text) => {
      for (const then of ['end', 'reset'] as const) {
        const s = await raw(Buffer.from(text), then);
        expect((await runRabbit(cfg(s.port), secrets, opts())).error?.code, then).toBe('connect_failed');
      }
    });

    it('a body that ends with the connection is refused: a reset could not be told from its end', async () => {
      for (const then of ['end', 'reset'] as const) {
        const s = await raw(Buffer.from('HTTP/1.1 200 OK\r\n\r\n[]'), then);
        expect((await runRabbit(cfg(s.port), secrets, opts())).error?.code).toBe('bad_response');
      }
    });

    it('bounds the number of queues and never truncates silently', async () => {
      const queues = Array.from({ length: 11 }, (_, i) => q(`q${i}`, 1, 1));
      const with10 = opts({ limits: { ...LIMITS, maxQueues: 10 } });
      const s = await fake({ queues });
      expect((await runRabbit(cfg(s.port), secrets, with10)).error).toEqual({ code: 'too_many_queues', params: { limit: 10 } });
      expect((await runRabbit(cfg(s.port), secrets, opts({ limits: { ...LIMITS, maxQueues: 11 } }))).ok).toBe(true);
      const filtered = await fake({ queues: [q('a', 1, 1)], filteredCount: 5000 });
      expect((await runRabbit(cfg(filtered.port), secrets, with10)).error?.code).toBe('too_many_queues');
    });

    it('rejects bad limits and options that are not given', async () => {
      for (const bad of [{ maxQueues: 0 }, { maxQueues: 500 }, { maxQueues: Number.NaN }, { maxResponseBytes: 10 }, { maxResponseBytes: Number.POSITIVE_INFINITY }, { maxResponseBytes: 2 * 1024 * 1024 + 1 }, { maxStateGapMs: 0 }, { maxStateGapMs: Number.NaN }, { maxStateGapMs: 86_400_001 }]) {
        expect((await runRabbit(cfg(1), secrets, opts({ limits: { ...LIMITS, ...bad } }))).error?.code, JSON.stringify(bad)).toBe('limits_invalid');
      }
      for (const key of ['queuesWithoutStats', 'emptyQueuesWithoutConsumers', 'brokerAlarm'] as const) {
        const policy = { ...POLICY };
        Reflect.deleteProperty(policy, key);
        expect((await runRabbit(cfg(1), secrets, opts({ policy }))).error).toEqual({ code: 'options_invalid', params: { field: 'policy' } });
      }
      for (const key of ['policy', 'limits', 'tlsMinVersion'] as const) {
        const without = { ...opts() };
        Reflect.deleteProperty(without, key);
        expect(['options_invalid', 'limits_invalid']).toContain((await runRabbit(cfg(1), secrets, without)).error?.code);
      }
    });

    it('does not use a proxy of the environment', async () => {
      for (const name of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'ALL_PROXY']) vi.stubEnv(name, 'http://192.0.2.1:3128');
      const s = await fake({ queues: [] });
      expect((await runRabbit(cfg(s.port), secrets, opts())).error).toBeNull();
    });
  });

  describe('a proxy or another service in front of the broker judges the target, whatever the size of its page is', () => {
    const html = (bytes: number): string => `<html>${'<p class="x">text</p>'.repeat(Math.ceil(bytes / 21))}</html>`;
    const plainPage = (bytes: number): string => `<html>${'a'.repeat(bytes)}</html>`;
    const chunkedAnswer = (status: string, body: string): Buffer => Buffer.from(`HTTP/1.1 ${status}\r\ntransfer-encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`);
    // the answer stands for the health request, or for the queue list after a healthy node
    const ask = async (request: 'health' | 'queues', answer: Buffer): Promise<{ error: RabbitResult['error']; subject: string | null; silent: boolean }> => {
      let connection = 0;
      const s = await rawServer((socket) => {
        connection += 1;
        const first = connection === 1;
        socket.once('data', () => socket.end(request === 'health' || !first ? answer : httpResponse('{"status":"ok"}')));
      });
      closers.push(() => s.close());
      const { error } = await runRabbit(cfg(s.port), secrets, opts());
      return { error, subject: error === null ? null : RABBIT_CODE_SUBJECTS[error.code], silent: error !== null && RABBIT_NOT_A_VERDICT.has(error.code) };
    };

    const statuses: readonly (readonly [string, string, string])[] = [
      ['500 Internal Server Error', 'http_error', 'http_error'],
      ['502 Bad Gateway', 'http_error', 'http_error'],
      ['503 Service Unavailable', 'http_error', 'http_error'],
      ['401 Unauthorized', 'auth_failed', 'auth_failed'],
      ['403 Forbidden', 'forbidden', 'forbidden'],
      ['404 Not Found', 'http_error', 'vhost_not_found'],
      ['302 Found', 'http_error', 'http_error'],
      ['204 No Content', 'bad_response', 'bad_response'],
    ];
    const sizes: readonly (readonly [string, (status: string) => Buffer])[] = [
      ['2 KB', (status) => httpResponse(html(2000), status)],
      ['10 KB with many quotes', (status) => httpResponse(html(10_000), status)],
      ['20 KB', (status) => httpResponse(html(20_000), status)],
      ['20 KB in chunks', (status) => chunkedAnswer(status, html(20_000))],
      ['200 KB', (status) => httpResponse(plainPage(200_000), status)],
      ['200 KB in chunks', (status) => chunkedAnswer(status, plainPage(200_000))],
      ['3 MB in chunks', (status) => chunkedAnswer(status, plainPage(3_000_000))],
      ['70 header lines', (status) => httpResponse('x', status, 'x-a: b\r\n'.repeat(70))],
      ['a header of 20 KB', (status) => httpResponse('x', status, `x-a: ${'b'.repeat(20_000)}\r\n`)],
    ];
    for (const [status, health, queues] of statuses) {
      it.each(sizes)(`${status}, %s`, async (_size, build) => {
        for (const [request, code] of [['health', health], ['queues', queues]] as const) {
          const result = await ask(request, build(status));
          expect(result.error?.code, request).toBe(code);
          if (code === 'http_error') expect(result.error?.params).toEqual({ status: Number(status.slice(0, 3)) });
          expect(result).toMatchObject({ subject: 'target', silent: false });
        }
      });
    }

    it.each([
      ['a landing page of 2 KB', httpResponse(html(2000)), 'bad_response', 'bad_response'],
      ['a landing page of 10 KB with many quotes', httpResponse(html(10_000)), 'bad_response', 'bad_response'],
      ['a landing page of 20 KB', httpResponse(html(20_000)), 'response_too_large', 'bad_response'],
      ['a landing page of 20 KB in chunks', chunkedAnswer('200 OK', html(20_000)), 'response_too_large', 'bad_response'],
      ['a page of 15 KB made of quotes', httpResponse('"a"'.repeat(5000)), 'response_too_large', 'bad_response'],
      ['a page of 40 KB made of quotes', httpResponse('"a"'.repeat(13_000)), 'response_too_large', 'bad_response'],
      ['70 header lines', httpResponse('{}', '200 OK', 'x-a: b\r\n'.repeat(70)), 'response_too_large', 'response_too_large'],
      ['a header of 20 KB', httpResponse('{}', '200 OK', `x-a: ${'b'.repeat(20_000)}\r\n`), 'response_too_large', 'response_too_large'],
      ['20 KB without a head', Buffer.from('x'.repeat(20_000)), 'bad_response', 'bad_response'],
      ['deep nesting', httpResponse('{"items":'.repeat(20)), 'bad_response', 'bad_response'],
      ['a list of lists', httpResponse(`{"items":[${'[],'.repeat(20)}[]]}`), 'bad_response', 'bad_response'],
      ['a string no queue name can be', httpResponse(`{"items":["${'x'.repeat(5000)}"]}`), 'bad_response', 'bad_response'],
    ])('200, %s', async (_name, answer, health, queues) => {
      for (const [request, code] of [['health', health], ['queues', queues]] as const) {
        const result = await ask(request, answer);
        expect(result.error?.code, request).toBe(code);
        expect(result).toMatchObject({ subject: 'target', silent: false });
      }
    });

    it.each([
      ['declared', httpResponse(EMPTY_PAGE.padEnd(LIMITS.maxResponseBytes + 1))],
      ['in chunks', chunkedAnswer('200 OK', EMPTY_PAGE.padEnd(LIMITS.maxResponseBytes + 1))],
      ['far above everything', chunkedAnswer('200 OK', EMPTY_PAGE.padEnd(3_000_000))],
      ['more members than queues can have', httpResponse(`{"items":[${Array.from({ length: 900 }, (_, i) => `"${i}"`).join(',')}]}`)],
      ['more items than a page', httpResponse(`{"items":[${Array.from({ length: 110 }, () => '{}').join(',')}]}`)],
    ])('only a list of the broker that is too large is a limit of the checker: %s', async (_name, answer) => {
      const list = await ask('queues', answer);
      expect(list.error?.code).toBe('queue_list_too_large');
      expect(list).toMatchObject({ subject: 'own_limit', silent: true });
      // the same bytes as the answer to the health request are never the broker's
      expect(await ask('health', answer)).toMatchObject({ subject: 'target', silent: false });
    });

    it('too many queues stay a limit of the checker', async () => {
      const result = await ask('queues', httpResponse('{"items":[],"filtered_count":5000}'));
      expect(result.error?.code).toBe('too_many_queues');
      expect(result).toMatchObject({ subject: 'own_limit', silent: true });
    });
  });

  describe('names of queues are text of the server', () => {
    it('a name that carries the password in any form is not shown', async () => {
      const basic = Buffer.from(`monitor:${PASSWORD}`).toString('base64');
      for (const name of [PASSWORD, `x-${PASSWORD.toUpperCase()}`, Buffer.from(PASSWORD).toString('base64'), Buffer.from(PASSWORD).toString('hex'), encodeURIComponent(PASSWORD), basic]) {
        const s = await fake({ queues: [q(name, 5000, 0)] });
        const r = await runRabbit(cfg(s.port, { no_consumers_s: 0 }), secrets, opts());
        expect(r.payload?.over_ready).toEqual([{ queue: REDACTED_NAME, messages_ready: 5000 }]);
        expect(r.payload?.without_consumers).toEqual([{ queue: REDACTED_NAME, seconds: 0 }]);
        expect(JSON.stringify(r).toLowerCase()).not.toContain(name.toLowerCase());
      }
    });

    it('control characters and lone surrogates are replaced, other names stay', async () => {
      const s = await fake({ queues: [q('a\u0000b\u001bc\u0085\ud800', 5000, 1), q('заказы 😀', 4000, 1)] });
      const r = await runRabbit(cfg(s.port), secrets, opts());
      expect(r.payload?.over_ready.map((finding) => finding.queue)).toEqual(['a?b?c??', 'заказы 😀']);
    });
  });

  describe('https with a CA of the tenant and reject_unauthorized', () => {
    const https = (port: number, extra: Record<string, unknown> = {}): Record<string, unknown> => cfg(port, { mgmt_url: `https://localhost:${port}`, ...extra });

    it('verifies against the CA of the config', async () => {
      const s = await fake({ tls: true, queues: [q('a', 1, 1)] });
      const good = await runRabbit(https(s.port, { ca: { secret: 'ca' } }), { ...secrets, ca: testPki().ca }, opts());
      expect(good.error).toBeNull();
      expect(good.payload?.queues_matched).toBe(1);
      expect((await runRabbit(https(s.port, { ca: { secret: 'ca' } }), { ...secrets, ca: testPki().otherCa }, opts())).error?.code).toBe('tls_verify_failed');
      expect((await runRabbit(https(s.port, { ca: { secret: 'ca' }, mgmt_url: `https://wrong.example:${s.port}` }), { ...secrets, ca: testPki().ca }, opts())).error?.code).toBe('tls_verify_failed');
      // without a CA the roots of the process do not know the test authority
      expect((await runRabbit(https(s.port), secrets, opts())).error?.code).toBe('tls_verify_failed');
    });

    it('says whether the broker was verified', async () => {
      const s = await fake({ tls: true, queues: [] });
      const verified = await runRabbit(https(s.port, { ca: { secret: 'ca' } }), { ...secrets, ca: testPki().ca }, opts());
      expect(verified.payload?.tls_verified).toBe(true);
      const unverified = await runRabbit(https(s.port, { reject_unauthorized: false }), secrets, opts());
      expect(unverified.payload?.tls_verified).toBe(false);
      const id = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
      for (const r of [verified, unverified]) expect(AgentToServer.safeParse({ type: 'result', check_id: id, env_id: id, ok: r.ok, latency_ms: r.latency_ms, error: null, payload: r.payload }).success).toBe(true);
    });

    it.each(brokenCaSecrets())('a CA secret that is no certificate is a fault of the configuration: %s', async (_name, ca) => {
      const s = await fake({ tls: true, queues: [] });
      for (const verify of [true, false]) {
        const r = await runRabbit(https(s.port, { ca: { secret: 'ca' }, reject_unauthorized: verify }), { ...secrets, ca }, opts());
        expect(r.error).toEqual({ code: 'secret_invalid', params: { field: 'ca' } });
        expect(RABBIT_CODE_SUBJECTS.secret_invalid).toBe('configuration');
      }
      expect(s.requests).toHaveLength(0);
    });

    it('skips the verification only when reject_unauthorized is false', async () => {
      const s = await fake({ tls: true, queues: [] });
      expect((await runRabbit(https(s.port, { reject_unauthorized: false, mgmt_url: `https://wrong.example:${s.port}` }), secrets, opts())).error).toBeNull();
      expect((await runRabbit(https(s.port, { reject_unauthorized: true }), secrets, opts())).error?.code).toBe('tls_verify_failed');
    });

    it('needs the CA secret it refers to', async () => {
      expect((await runRabbit(https(1, { ca: { secret: 'ca' } }), secrets, opts())).error).toEqual({ code: 'secret_missing', params: { field: 'ca' } });
      expect((await runRabbit(https(1, { ca: { secret: 'ca' } }), { ...secrets, ca: 'x'.repeat(65_537) }, opts())).error).toEqual({ code: 'secret_invalid', params: { field: 'ca' } });
    });
  });

  it('https is verified against the roots of the process: name, chain, nothing switched off', async () => {
    const s = await fake({ tls: true, queues: [q('a', 1, 1)] });
    const dir = mkdtempSync(join(tmpdir(), 'dozor-checkers-'));
    try {
      const file = join(dir, 'ca.pem');
      // a certificate only, no key
      writeFileSync(file, testPki().ca);
      const child = new URL('./https-child.ts', import.meta.url);
      const run = async (host: string, env: Record<string, string>): Promise<string> => (await runChild(child, [String(s.port), host], 30_000, env)).stdout.trim();
      expect(await run('localhost', { NODE_EXTRA_CA_CERTS: file })).toBe('ok 1');
      expect(await run('wrong.example', { NODE_EXTRA_CA_CERTS: file })).toBe('tls_verify_failed -');
      expect(await run('localhost', { NODE_TLS_REJECT_UNAUTHORIZED: '0' })).toBe('tls_verify_failed -');
    } finally {
      rmSync(dir, { recursive: true });
    }
  }, 60_000);

  describe('input fails closed', () => {
    const base = cfg(15672);
    const cases: [string, Record<string, unknown>][] = [
      ['mgmt_url', { ...base, mgmt_url: 'ftp://x' }],
      ['mgmt_url', { ...base, mgmt_url: 'not a url' }],
      ['mgmt_url', { ...base, mgmt_url: `http://user:${PASSWORD}@127.0.0.1:15672` }],
      ['mgmt_url', { ...base, mgmt_url: 'http://127.0.0.1:15672/?x=1' }],
      ['mgmt_url', { ...base, mgmt_url: 'http://127.0.0.1:15672/#x' }],
      ['mgmt_url', { ...base, mgmt_url: 'http://127.0.0.1:0' }],
      ['mgmt_url', { ...base, mgmt_url: undefined }],
      ['vhost', { ...base, vhost: 5 }],
      ['queues', { ...base, queues: '' }],
      ['queues', { ...base, queues: 'a\nb' }],
      ['queues', { ...base, queues: 'x'.repeat(256) }],
      ['max_ready', { ...base, max_ready: Number.NaN }],
      ['max_ready', { ...base, max_ready: null }],
      ['max_ready', { ...base, max_ready: -1 }],
      ['max_ready', { ...base, max_ready: 1.5 }],
      ['max_ready', { ...base, max_ready: '1000' }],
      ['no_consumers_s', { ...base, no_consumers_s: Number.POSITIVE_INFINITY }],
      ['no_consumers_s', { ...base, no_consumers_s: -5 }],
      ['auth', { ...base, auth: undefined }],
      ['auth', { ...base, auth: `guest:${PASSWORD}` }],
      // keys the contract does not have
      ['ca', { ...base, ca: { secret: 'x' } }],
      ['ca', { ...base, ca: 'plain' }],
      ['reject_unauthorized', { ...base, reject_unauthorized: 'false' }],
      ['config', { ...base, surprise: 1 }],
    ];
    it.each(cases)('rejects a bad %s', async (field, config) => {
      const r = await runRabbit(config, secrets, opts());
      expect(r.error?.code).toBe('config_invalid');
      expect(r.error?.params['field']).toBe(field);
      expect(JSON.stringify(r)).not.toContain(PASSWORD);
    });

    it('requires usable credentials', async () => {
      const ask = async (auth: unknown): Promise<RabbitResult['error']> => (await runRabbit(cfg(1), { auth: auth as never }, opts())).error;
      for (const bad of [undefined, null, '']) expect(await ask(bad), String(bad)).toEqual({ code: 'secret_missing', params: { field: 'auth' } });
      for (const bad of ['monitor', ':x', 'monitor:', 'a\u0001b:x', 'a\u0000:x', { username: 'a', password: 'b' }, 5, `a:${'x'.repeat(65_536)}`]) {
        expect(await ask(bad), JSON.stringify(bad).slice(0, 20)).toEqual({ code: 'secret_invalid', params: { field: 'auth' } });
      }
    });
  });
});

describe('HttpGuard', () => {
  const guard = (): HttpGuard => new HttpGuard(1024);
  const head = (lines: string, status = 'HTTP/1.1 200 OK'): Buffer => Buffer.from(`${status}\r\n${lines}\r\n`, 'latin1');

  it('holds the head back until it is complete, then lets the bytes through', () => {
    const one = guard();
    const bytes = Buffer.concat([head('content-length: 2\r\n'), Buffer.from('[]')]);
    const pieces = [...bytes].flatMap((byte) => one.incoming(Buffer.from([byte])));
    expect(Buffer.concat(pieces).equals(bytes)).toBe(true);
    expect(pieces[0]?.equals(head('content-length: 2\r\n'))).toBe(true);
  });

  it.each([
    ['HTTP/1.1 101 Switching Protocols', 'upgrade: x\r\ncontent-length: 0\r\n'],
    ['HTTP/1.1 100 Continue', ''],
    ['HTTP/1.1 101 Switching Protocols', 'content-length: 0\r\n'],
    ['HTTP/1.1 103 Early Hints', 'content-length: 0\r\n'],
    ['HTTP/1.1 600 X', 'content-length: 0\r\n'],
    ['HTTP/1.1 0200 X', 'content-length: 0\r\n'],
    ['HTTP/2.0 200 OK', 'content-length: 0\r\n'],
    ['HTTP/1.1 200 304 ', ''],
    ['HTTP/1.1 200 OK', ''],
    ['HTTP/1.1 200 OK', 'content-length: 1\r\ncontent-length: 1\r\n'],
    ['HTTP/1.1 200 OK', 'content-length: 1\r\nContent-Length: 2\r\n'],
    ['HTTP/1.1 200 OK', 'content-length: 1\r\ntransfer-encoding: chunked\r\n'],
    ['HTTP/1.1 200 OK', 'content-length: +1\r\n'],
    ['HTTP/1.1 200 OK', 'content-length: 1, 1\r\n'],
    ['HTTP/1.1 200 OK', 'transfer-encoding: gzip, chunked\r\n'],
    ['HTTP/1.1 200 OK', 'content-encoding: gzip\r\ncontent-length: 0\r\n'],
    ['HTTP/1.1 200 OK', 'upgrade: h2c\r\ncontent-length: 0\r\n'],
    ['HTTP/1.1 200 OK', 'transfer-encoding: \xa0chunked\r\n'],
    ['HTTP/1.1 200 OK', 'transfer-encoding: chunked\xa0\r\n'],
    ['HTTP/1.1 200 OK', 'transfer-encoding: chunked\t\r\n'],
    ['HTTP/1.1 200 OK', 'content-length: \xa02\r\n'],
    ['HTTP/1.1 200 OK', 'content-length: 2\xa0\r\n'],
    ['HTTP/1.1 200 OK', 'content-length: 2\t\r\n'],
    ['HTTP/1.1 200 OK', 'content-encoding: identity\xa0\r\ncontent-length: 2\r\n'],
    ['HTTP/1.1 200 OK', 'a b: c\r\ncontent-length: 0\r\n'],
    ['HTTP/1.1 200 OK', 'a\r\ncontent-length: 0\r\n'],
    ['HTTP/1.1 200 OK', 'a: b\r\n c\r\ncontent-length: 0\r\n'],
    ['HTTP/1.1 200 OK', 'a: b\0c\r\ncontent-length: 0\r\n'],
    ['HTTP/1.1 200 OK', 'a: b\nc: d\r\ncontent-length: 0\r\n'],
  ])('refuses %j with %j', (status, lines) => {
    expect(() => guard().incoming(head(lines, status))).toThrow('bad_response');
  });

  it('bounds the head, the headers and everything that arrives', () => {
    expect(() => guard().incoming(Buffer.from(`HTTP/1.1 200 OK\r\na: ${'x'.repeat(17_000)}`))).toThrow('response_too_large');
    expect(() => guard().incoming(head(`${'a: b\r\n'.repeat(65)}`))).toThrow('response_too_large');
    expect(() => guard().incoming(head('content-length: 1025\r\n'))).toThrow('response_too_large');
    expect(guard().incoming(head('content-length: 1024\r\n'))).toHaveLength(1);
    const endless = guard();
    endless.incoming(head('transfer-encoding: chunked\r\n'));
    expect(() => {
      for (let i = 0; i < 100; i += 1) endless.incoming(Buffer.alloc(1024));
    }).toThrow('response_too_large');
  });

  it.each(['chunked', ' chunked', '\tchunked', ' \t chunked', 'chunked ', '\t chunked   ', 'CHUNKED'])('reads the transfer encoding %j as the parser does', async (value) => {
    expect(guard().incoming(head(`transfer-encoding:${value}\r\n`))).toHaveLength(1);
    const s = await raw(Buffer.from(`HTTP/1.1 200 OK\r\ntransfer-encoding:${value}\r\n\r\n${EMPTY_PAGE.length.toString(16)}\r\n${EMPTY_PAGE}\r\n0\r\n\r\n`));
    expect((await runRabbit(cfg(s.port), secrets, opts())).error).toBeNull();
  });

  it('knows the status as soon as its line is there, and what was too large', () => {
    const one = guard();
    one.incoming(Buffer.from('HTTP/1.1 502 Bad Gate'));
    expect(one.status).toBeNull();
    one.incoming(Buffer.from('way\r\nx-a: '));
    expect(one.status).toBe(502);
    expect(one.oversized).toBeNull();
    expect(() => one.incoming(Buffer.alloc(17_000, 'b'))).toThrow('response_too_large');
    expect(one).toMatchObject({ status: 502, oversized: 'head' });
    const declared = guard();
    expect(() => declared.incoming(head('content-length: 1025\r\n'))).toThrow('response_too_large');
    expect(declared).toMatchObject({ status: 200, oversized: 'body' });
    // one chunk with the head and more than everything allowed
    const all = guard();
    expect(() => all.incoming(Buffer.concat([head('transfer-encoding: chunked\r\n'), Buffer.alloc(90_000)]))).toThrow('response_too_large');
    expect(all).toMatchObject({ status: 200, oversized: 'body' });
    for (const line of ['HTTP/1.1 101 X', 'HTTP/2 502 X', 'x', `HTTP/1.1 502 ${'x'.repeat(300)}`]) {
      const bad = guard();
      expect(() => bad.incoming(Buffer.from(`${line}\r\n\r\n`))).toThrow('bad_response');
      expect(bad.status, line).toBeNull();
    }
  });

  it('checks a long header line in linear time', () => {
    const started = performance.now();
    expect(() => guard().incoming(head(`a:${' '.repeat(16_000)}\0\r\ncontent-length: 0\r\n`))).toThrow('bad_response');
    expect(() => guard().incoming(head(`transfer-encoding: x${' '.repeat(16_000)}x\r\n`))).toThrow('bad_response');
    expect(performance.now() - started).toBeLessThan(200);
  });
});
