// One in-flight cap per process (T-281): the RSS feed of the public module and every other route of an anonymous address take their
// slots from the same IN_FLIGHT pair the foundation provides, released on every way out (answer, error, a client that went away).
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Controller, type INestApplication, Module } from '@nestjs/common';
import { defineEndpoint, ErrorResponse, NONE, PUBLIC } from '@dozor/contracts/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { publicModule } from '../modules/public/module.ts';
import type { SubscriptionMailer } from '../modules/public/mail.ts';
import { createApi } from './bootstrap.ts';
import { createLogger } from './logger.ts';
import { anonymousInFlightKey, CALLER_MAX_IN_FLIGHT, type InFlightLimits } from './rate-limit.ts';
import { Route } from './route.ts';
import { type ApiDatabase, IN_FLIGHT, LIMITERS } from './tokens.ts';

/** The page lookups of the public routes wait here; `failLookups` makes them throw (a database error) once let through. */
let lookupsEntered = 0;
let openLookups: () => void = () => undefined;
let lookupGate: Promise<void> = Promise.resolve();
let failLookups = false;

/** No page exists: a public read that passes the gate answers 404 once its lookup is let through. */
function fakeDatabase(): ApiDatabase {
  const scope = { query: () => Promise.resolve([]) };
  return {
    models: {},
    lookup: async (_kind: string, _value: unknown, fn: (s: unknown) => Promise<unknown>) => {
      lookupsEntered += 1;
      await lookupGate;
      if (failLookups) throw new Error('the database went away');
      return fn(scope);
    },
    tenant: () => Promise.reject(new Error('no tenant scopes here')),
    user: () => Promise.reject(new Error('no user scopes here')),
    close: () => Promise.resolve(),
  } as unknown as ApiDatabase;
}

/** A public route of another module that waits until the test opens `slowGate`. */
const slowPublic = defineEndpoint({ ...NONE, id: 't.inflightSlow', method: 'GET', path: '/api/v1/t/inflight-slow', auth: PUBLIC, response: z.object({ ok: z.literal(true) }), summary: 'slow' });
let slowEntered = 0;
let openSlow: () => void = () => undefined;
let slowGate: Promise<void> = Promise.resolve();

@Controller()
class SlowController {
  @Route(slowPublic)
  async slow(): Promise<unknown> {
    slowEntered += 1;
    await slowGate;
    return { ok: true };
  }
}
@Module({ controllers: [SlowController] })
class SlowModule {}

const silent: SubscriptionMailer = { send: () => undefined };
const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const logger = createLogger(() => undefined);

async function until(ready: () => boolean): Promise<boolean> {
  for (let waited = 0; waited < 3_000; waited += 5) {
    if (ready()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return ready();
}

const A = '198.51.100.7';
const B = '198.51.100.8';

let api: INestApplication | undefined;

/** The API with the public module and the slow module, the default in-flight caps, X-Forwarded-For from the local proxy. */
async function start(): Promise<{ url: string; caps: InFlightLimits }> {
  lookupsEntered = 0;
  slowEntered = 0;
  failLookups = false;
  lookupGate = new Promise<void>((resolve) => {
    openLookups = resolve;
  });
  slowGate = new Promise<void>((resolve) => {
    openSlow = resolve;
  });
  api = await createApi({
    database: fakeDatabase(),
    keyring,
    logger,
    modules: [
      { name: 'public', module: publicModule({ settings: { linkKeys: null, publicUrl: null, smtp: null }, mailer: silent }) },
      { name: 'slow', module: SlowModule },
    ],
    limits: { address: { limit: 10_000, windowMs: 60_000 }, caller: { limit: 10_000, windowMs: 60_000 } },
    trustedProxies: ['127.0.0.1'],
  });
  await api.listen(0, '127.0.0.1');
  const url = (await api.getUrl()).replace('[::1]', '127.0.0.1');
  return { url, caps: api.get<InFlightLimits>(IN_FLIGHT) };
}

afterEach(async () => {
  openLookups();
  openSlow();
  await api?.close();
  api = undefined;
});

const from = (address: string, signal?: AbortSignal): RequestInit => ({ headers: { 'x-forwarded-for': address }, ...(signal === undefined ? {} : { signal }) });

async function refused(answer: Response): Promise<boolean> {
  return answer.status === 429 && answer.headers.get('retry-after') === '1' && ErrorResponse.parse(await answer.json()).error.code === 'rate_limited';
}

describe('one in-flight cap per process for the RSS feed and the pipeline routes (T-281)', () => {
  it('the foundation provides one pair of caps, the default ones, apart from the rate limiters', async () => {
    const { caps } = await start();
    if (api === undefined) throw new Error('not started');
    expect(api.get(IN_FLIGHT)).toBe(caps);
    expect(api.get(IN_FLIGHT)).not.toBe(api.get(LIMITERS));
    expect(CALLER_MAX_IN_FLIGHT).toBe(16);
  });

  it('16 requests of an address on another route: its RSS (both prefixes) and status are refused, another address is not', async () => {
    const { url, caps } = await start();
    openLookups();
    const key = anonymousInFlightKey(A);
    const holding = Array.from({ length: CALLER_MAX_IN_FLIGHT }, () => fetch(`${url}/api/v1/t/inflight-slow`, from(A)));
    expect(await until(() => slowEntered === CALLER_MAX_IN_FLIGHT)).toBe(true);
    expect(caps.callers.running(key)).toBe(CALLER_MAX_IN_FLIGHT);

    expect(await refused(await fetch(`${url}/public/v1/acme/feed.rss`, from(A)))).toBe(true);
    expect(await refused(await fetch(`${url}/api/public/v1/acme/feed.rss`, from(A)))).toBe(true);
    expect(await refused(await fetch(`${url}/public/v1/acme/status`, from(A)))).toBe(true);
    // Refused at the gate: the page was never looked up.
    expect(lookupsEntered).toBe(0);
    // A preflight is the edge's own answer and takes no slot.
    expect((await fetch(`${url}/public/v1/acme/feed.rss`, { ...from(A), method: 'OPTIONS' })).status).toBe(204);
    // Another address has a bucket of its own: its feed passes the gate (and finds no page).
    expect((await fetch(`${url}/public/v1/acme/feed.rss`, from(B))).status).toBe(404);
    expect(lookupsEntered).toBe(1);

    openSlow();
    expect((await Promise.all(holding)).map((answer) => answer.status)).toEqual(Array<number>(CALLER_MAX_IN_FLIGHT).fill(200));
    expect(await until(() => caps.callers.size === 0)).toBe(true);
    expect((await fetch(`${url}/public/v1/acme/feed.rss`, from(A))).status).toBe(404);
    expect(caps.callers.size).toBe(0);
  });

  it('16 RSS reads of an address: its requests on another route and in the public module are refused, another address is not', async () => {
    const { url, caps } = await start();
    const key = anonymousInFlightKey(A);
    // Different pages, so every read waits on a lookup of its own (parallel misses of one page share a read).
    const holding = Array.from({ length: CALLER_MAX_IN_FLIGHT }, (_, n) => fetch(`${url}/public/v1/page-${String(n)}/feed.rss`, from(A)));
    expect(await until(() => lookupsEntered === CALLER_MAX_IN_FLIGHT)).toBe(true);
    expect(caps.callers.running(key)).toBe(CALLER_MAX_IN_FLIGHT);

    expect(await refused(await fetch(`${url}/api/v1/t/inflight-slow`, from(A)))).toBe(true);
    expect(await refused(await fetch(`${url}/public/v1/other/components`, from(A)))).toBe(true);
    expect(await refused(await fetch(`${url}/api/public/v1/other/feed.rss`, from(A)))).toBe(true);
    expect(slowEntered).toBe(0);
    expect(lookupsEntered).toBe(CALLER_MAX_IN_FLIGHT);

    const other = fetch(`${url}/api/v1/t/inflight-slow`, from(B));
    expect(await until(() => slowEntered === 1)).toBe(true);
    expect(caps.callers.running(anonymousInFlightKey(B))).toBe(1);

    openLookups();
    openSlow();
    expect((await Promise.all(holding)).map((answer) => answer.status)).toEqual(Array<number>(CALLER_MAX_IN_FLIGHT).fill(404));
    expect((await other).status).toBe(200);
    expect(await until(() => caps.callers.size === 0)).toBe(true);
  });

  it('an RSS read that fails frees its slot', async () => {
    const { url, caps } = await start();
    failLookups = true;
    openLookups();
    for (let n = 0; n < CALLER_MAX_IN_FLIGHT + 2; n += 1) {
      const answer = await fetch(`${url}/public/v1/page-${String(n)}/feed.rss`, from(A));
      expect(answer.status).toBe(500);
      expect(ErrorResponse.parse(await answer.json()).error.code).toBe('internal');
    }
    expect(await until(() => caps.callers.size === 0)).toBe(true);
    // More failed reads than the cap, one after another: none of them kept its slot.
    failLookups = false;
    expect((await fetch(`${url}/api/public/v1/acme/feed.rss`, from(A))).status).toBe(404);
    expect(caps.callers.size).toBe(0);
  });

  it('an RSS read whose client went away keeps its slot while it runs and frees it when it ends', async () => {
    const { url, caps } = await start();
    const key = anonymousInFlightKey(A);
    const aborts = Array.from({ length: CALLER_MAX_IN_FLIGHT }, () => new AbortController());
    const gone = aborts.map((abort, n) => fetch(`${url}/public/v1/page-${String(n)}/feed.rss`, from(A, abort.signal)).catch(() => 'aborted'));
    expect(await until(() => lookupsEntered === CALLER_MAX_IN_FLIGHT)).toBe(true);
    for (const abort of aborts) abort.abort();
    expect(await Promise.all(gone)).toEqual(Array<string>(CALLER_MAX_IN_FLIGHT).fill('aborted'));
    // The reads still run on the server: the address is still at its cap, on any route.
    expect(caps.callers.running(key)).toBe(CALLER_MAX_IN_FLIGHT);
    expect(await refused(await fetch(`${url}/api/v1/t/inflight-slow`, from(A)))).toBe(true);
    openLookups();
    expect(await until(() => caps.callers.size === 0)).toBe(true);
    openSlow();
    expect((await fetch(`${url}/api/v1/t/inflight-slow`, from(A))).status).toBe(200);
    expect(caps.callers.size).toBe(0);
  });
});
