// Against a real RabbitMQ: DOZOR_TEST_RABBIT_URL=http://user:password@127.0.0.1:port (management API, read only: GET requests of the
// checker) and DOZOR_TEST_AMQP_URL=amqp://user:password@127.0.0.1:port/vhost, a vhost and user of your own (db.sh): the test
// declares and deletes queues named t072-check-* there (see integration.config.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Dial } from '../data-shared/index.ts';
import { requiredUrl } from '../data-shared/testing/integration.config.ts';
import { RABBIT_OPTIONS } from '../data-shared/testing/options.ts';
import { amqpTestClient, type AmqpTestClient } from './amqp-test-client.ts';
import { runRabbit, type RabbitRunOptions } from './index.ts';

const url = requiredUrl('DOZOR_TEST_RABBIT_URL');
const amqpUrl = requiredUrl('DOZOR_TEST_AMQP_URL');
const vhost = decodeURIComponent(amqpUrl.pathname.slice(1));
const admin = { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
// a `login` secret as the contract stores it
const auth = `${admin.username}:${admin.password}`;
const base = { mgmt_url: `http://mq.integration.example:${url.port}`, auth: { secret: 'mq' }, vhost, queues: 't072-check-*' };
const dial: Dial = () => Promise.resolve({ ok: true, address: url.hostname });
const options: RabbitRunOptions = { ...RABBIT_OPTIONS, limits: { ...RABBIT_OPTIONS.limits, maxResponseBytes: 1024 * 1024 }, clock: { now: () => Date.now() }, dial, timeoutMs: 10_000 };

const names = ['t072-check-a', 't072-check-б'];

describe('rabbitmq checker against a real broker', () => {
  let amqp: AmqpTestClient | null = null;
  beforeAll(async () => {
    amqp = await amqpTestClient(amqpUrl);
    for (const name of names) await amqp.declare(name);
    for (let i = 0; i < 3; i += 1) amqp.publish('t072-check-a', 'x');
  });
  afterAll(async () => {
    if (amqp === null) return;
    for (const name of names) await amqp.remove(name);
    await amqp.close();
  });

  it('a just declared queue without statistics is not a broken answer', async () => {
    const r = await runRabbit(base, { auth }, options);
    expect(r.error).toBeNull();
    expect(r.payload?.node_ok).toBe(true);
    expect(r.payload?.queues_matched).toBe(2);
  });

  it('sees messages and missing consumers once the broker has statistics', async () => {
    let state: RabbitRunOptions['state'] = null;
    let last = await runRabbit({ ...base, max_ready: 3, no_consumers_s: 1 }, { auth }, options);
    for (let i = 0; i < 40 && !(last.payload?.queues_over_ready === 1 && last.payload.queues_without_consumers_too_long === 2); i += 1) {
      state = last.state;
      await new Promise((resolve) => setTimeout(resolve, 500));
      last = await runRabbit({ ...base, max_ready: 3, no_consumers_s: 1 }, { auth }, { ...options, state });
    }
    expect(last.error).toEqual({ code: 'ready_exceeded', params: { queues: 1, max_ready: 3 } });
    expect(last.payload?.over_ready).toEqual([{ queue: names[0], messages_ready: 3 }]);
    expect(last.payload?.without_consumers.map((finding) => finding.queue).sort()).toEqual([...names].sort());
    expect(last.payload?.violations).toEqual(['ready_exceeded', 'no_consumers']);
    expect((await runRabbit({ ...base, max_ready: 4, no_consumers_s: 3600 }, { auth }, options)).error).toBeNull();
  });

  it('the filter of the broker and the mask agree, also for names outside ASCII', async () => {
    for (const [mask, count] of [['t072-check-?', 2], ['*-б', 1], ['t072-check-б', 1], ['t072-check-a', 1], ['t072*a', 1], ['t072-check-', 0]] as const) {
      const r = await runRabbit({ ...base, queues: mask }, { auth }, options);
      expect(r.error, mask).toBeNull();
      expect(r.payload?.queues_matched, mask).toBe(count);
    }
  });

  it('reports wrong credentials, an account without the management tag and an unknown vhost', async () => {
    expect((await runRabbit(base, { auth: `${admin.username}:wrong-value` }, options)).error).toEqual({ code: 'auth_failed', params: {} });
    const slot = `${decodeURIComponent(amqpUrl.username)}:${decodeURIComponent(amqpUrl.password)}`;
    expect((await runRabbit(base, { auth: slot }, options)).error?.code).toBe('auth_failed');
    expect((await runRabbit({ ...base, vhost: 't072-no-such-vhost' }, { auth }, options)).error?.code).toBe('vhost_not_found');
  });
});
