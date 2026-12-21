// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { endpoints as agents } from '@dozor/contracts/agents';
import { endpoints as alerting } from '@dozor/contracts/alerting';
import { endpoints as analytics } from '@dozor/contracts/analytics';
import { endpoints as auth } from '@dozor/contracts/auth';
import { endpoints as channels } from '@dozor/contracts/channels';
import { endpoints as checks } from '@dozor/contracts/checks';
import { endpoints as deploys } from '@dozor/contracts/deploys';
import { endpoints as digest } from '@dozor/contracts/digest';
import { endpoints as environments } from '@dozor/contracts/environments';
import { endpoints as heartbeat } from '@dozor/contracts/heartbeat';
import { endpoints as imports } from '@dozor/contracts/imports';
import { endpoints as incidents } from '@dozor/contracts/incidents';
import { endpoints as maintenance } from '@dozor/contracts/maintenance';
import { endpoints as me } from '@dozor/contracts/me';
import { endpoints as oncall } from '@dozor/contracts/oncall';
import { endpoints as orgs } from '@dozor/contracts/orgs';
import { endpoints as policies } from '@dozor/contracts/policies';
import { endpoints as publicApi } from '@dozor/contracts/public';
import { endpoints as routes } from '@dozor/contracts/routes';
import { endpoints as secrets } from '@dozor/contracts/secrets';
import { endpoints as services } from '@dozor/contracts/services';
import { endpoints as slo } from '@dozor/contracts/slo';
import { endpoints as statusPages } from '@dozor/contracts/status-pages';
import { endpoints as telegram } from '@dozor/contracts/telegram';
import { endpoints as templates } from '@dozor/contracts/templates';
import { ApiClient, ORG_HEADER, companyHeaders, isAccountPath, isValidIdempotencyKey, type ApiClientOptions } from './client';
import { MissingCsrfTokenError, csrfHeaders, readCookie } from './csrf';
import { keyIsSettled } from './action-key';
import { API_ASSUMPTIONS } from '../assumptions';
import { attemptsLeftOf } from '../../features/auth/validation';
import { AbortedError, ApiError, NetworkError, TimeoutError, apiErrorFrom, isApiError, isRetryable } from './errors';

afterEach(() => {
  vi.useRealTimers();
});

interface FetchArgs {
  url: string;
  init: RequestInit;
}

function json(status: number, body: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function setup(respond: (args: FetchArgs) => Response | Promise<Response>, extra: Partial<ApiClientOptions> = {}) {
  const calls: FetchArgs[] = [];
  const fetchFn: typeof fetch = (url, init) => {
    const args = { url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url, init: init ?? {} };
    calls.push(args);
    return Promise.resolve(respond(args));
  };
  const client = new ApiClient({
    baseUrl: '/api/v1',
    csrf: { strategy: 'double-submit', cookieName: 'dozor_csrf', headerName: 'X-CSRF-Token' },
    fetch: fetchFn,
    cookies: () => 'a=1; dozor_csrf=tok%20en',
    newId: () => 'idem-key-0001',
    ...extra,
  });
  return { client, calls };
}

function headersOf(call: FetchArgs | undefined): Record<string, string> {
  return (call?.init.headers ?? {}) as Record<string, string>;
}

const identity = (raw: unknown): unknown => raw;
const KEY = 'action-key-0001';

describe('ApiClient requests', () => {
  it('sends a GET with the cookie session, no CSRF header, no Idempotency-Key, no tokens', async () => {
    const { client, calls } = setup(() => json(200, { ok: true }));
    await expect(client.request({ path: '/me', query: { a: 1, b: undefined, c: 'x y' }, parse: identity })).resolves.toEqual({ ok: true });
    expect(calls[0]?.url).toBe('/api/v1/me?a=1&c=x+y');
    expect(calls[0]?.init.credentials).toBe('same-origin');
    const headers = headersOf(calls[0]);
    expect(headers['X-CSRF-Token']).toBeUndefined();
    expect(headers['Idempotency-Key']).toBeUndefined();
    expect(headers['Authorization']).toBeUndefined();
  });

  it('a POST carries the CSRF token from the cookie and the Idempotency-Key it was given', async () => {
    const { client, calls } = setup(() => json(201, { id: 1 }));
    await client.request({ method: 'POST', path: '/x', body: { a: 1 }, idempotencyKey: KEY, parse: identity });
    const headers = headersOf(calls[0]);
    expect(headers['X-CSRF-Token']).toBe('tok en');
    expect(headers['Idempotency-Key']).toBe(KEY);
    expect(headers['Content-Type']).toBe('application/json');
    expect(calls[0]?.init.body).toBe('{"a":1}');
  });

  it('the key must satisfy the CONTRACT schema (8-255 printable ASCII): shorter, longer, spaces and non-ASCII are rejected before sending', async () => {
    const { client, calls } = setup(() => json(200, {}));
    const table: Array<[string, boolean]> = [
      ['', false], ['a', false], ['ab', false], ['1234567', false], ['12345678', true], ['k'.repeat(255), true], ['k'.repeat(256), false],
      ['has space-1', false], ['tab\tkey-0001', false], ['\u043a\u043b\u044e\u0447-000001', false], ['~!@#$%^&*()-_=+', true],
    ];
    for (const [key, ok] of table) {
      expect(isValidIdempotencyKey(key), JSON.stringify(key)).toBe(ok);
      const before = calls.length;
      const result = client.request({ method: 'POST', path: '/x', idempotencyKey: key, parse: identity });
      if (ok) await expect(result).resolves.toEqual({});
      else await expect(result).rejects.toBeInstanceOf(RangeError);
      expect(calls.length - before).toBe(ok ? 1 : 0);
    }
  });

  it('a retry of the same action sends the same key every time', async () => {
    const { client, calls } = setup(() => json(200, {}));
    for (let i = 0; i < 3; i += 1) await client.request({ method: 'POST', path: '/x', idempotencyKey: KEY, parse: identity });
    expect(calls.map((c) => headersOf(c)['Idempotency-Key'])).toEqual([KEY, KEY, KEY]);
  });

  it('PUT, PATCH and DELETE get the CSRF header but no Idempotency-Key (POST only)', async () => {
    const { client, calls } = setup(() => json(204, undefined));
    for (const method of ['PUT', 'PATCH', 'DELETE'] as const) await client.request({ method, path: '/x', parse: identity });
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(headersOf(c)['X-CSRF-Token']).toBe('tok en');
      expect(headersOf(c)['Idempotency-Key']).toBeUndefined();
    }
  });

  it('a missing CSRF cookie fails closed: nothing is sent', async () => {
    const { client, calls } = setup(() => json(200, {}), { cookies: () => 'a=1' });
    await expect(client.request({ method: 'POST', path: '/x', idempotencyKey: KEY, parse: identity })).rejects.toBeInstanceOf(MissingCsrfTokenError);
    expect(calls).toHaveLength(0);
    await expect(client.request({ path: '/x', parse: identity })).resolves.toEqual({});
  });

  it('204 gives undefined', async () => {
    const { client } = setup(() => json(204, undefined));
    await expect(client.request({ method: 'DELETE', path: '/x', parse: identity })).resolves.toBeUndefined();
  });

  it('rejects a path without a leading slash and a non-positive or NaN timeout', async () => {
    const { client } = setup(() => json(200, {}));
    await expect(client.request({ path: 'me', parse: identity })).rejects.toBeInstanceOf(RangeError);
    await expect(client.request({ path: '/me', timeoutMs: 0, parse: identity })).rejects.toBeInstanceOf(RangeError);
    await expect(client.request({ path: '/me', timeoutMs: Number.NaN, parse: identity })).rejects.toBeInstanceOf(RangeError);
  });

  it('a body the parser refuses is an error, not a success', async () => {
    const { client } = setup(() => json(200, { bad: true }));
    const error = await client.request({ path: '/x', parse: () => { throw new TypeError('shape'); } }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ApiError', code: 'invalid_response', mayHaveBeenApplied: false });
    expect(error instanceof Error ? error.cause : null).toMatchObject({ message: 'shape' });
  });

  it('a 200 that is not JSON is invalid_response', async () => {
    const { client } = setup(() => new Response('<html>', { status: 200 }));
    await expect(client.request({ path: '/x', parse: identity })).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

describe('bounded bodies', () => {
  it('refuses a body past the cap, by its declared length and by what actually streams in', async () => {
    const declared = setup(() => new Response('{}', { status: 200, headers: { 'Content-Length': '999999' } }), { maxBodyBytes: 100 });
    await expect(declared.client.request({ path: '/x', parse: identity })).rejects.toMatchObject({ code: 'invalid_response' });
    const streamed = setup(() => new Response(JSON.stringify({ pad: 'x'.repeat(500) }), { status: 200 }), { maxBodyBytes: 100 });
    await expect(streamed.client.request({ path: '/x', parse: identity })).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('an oversized answer that arrives after the session ended is an abort, not an invalid answer', async () => {
    const { client } = setup(() => new Response(JSON.stringify({ pad: 'x'.repeat(500) }), { status: 200 }), { maxBodyBytes: 100 });
    const pending = client.request({ path: '/x', parse: identity }).catch((e: unknown) => e);
    client.endSession();
    expect(await pending).toMatchObject({ name: 'AbortedError' });
  });

  it('multi-byte text split across chunks is decoded whole and counted in bytes', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ text: 'Ж'.repeat(10) }));
    // cut in the middle of a two-byte character
    const cut = bytes.indexOf(0xd0) + 1;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, cut));
        controller.enqueue(bytes.slice(cut));
        controller.close();
      },
    });
    const ok = setup(() => new Response(body, { status: 200 }), { maxBodyBytes: bytes.length });
    await expect(ok.client.request({ path: '/x', parse: identity })).resolves.toEqual({ text: 'Ж'.repeat(10) });
    // one byte under the size of the body refuses it: the cap counts bytes (the text is shorter than that in characters)
    const small = setup(() => new Response(JSON.stringify({ text: 'Ж'.repeat(10) }), { status: 200 }), { maxBodyBytes: bytes.length - 1 });
    await expect(small.client.request({ path: '/x', parse: identity })).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('reads a body under the cap', async () => {
    const { client } = setup(() => json(200, { ok: true }), { maxBodyBytes: 100 });
    await expect(client.request({ path: '/x', parse: identity })).resolves.toEqual({ ok: true });
  });
});

describe('typed errors', () => {
  it('maps {error:{code,message,field}} to ApiError by code', async () => {
    const { client } = setup(() => json(422, { error: { code: 'validation_failed', message: 'bad', field: 'name' } }));
    const error = await client.request({ path: '/x', parse: identity }).catch((e: unknown) => e);
    expect(isApiError(error, 'validation_failed')).toBe(true);
    expect(error).toMatchObject({ status: 422, field: 'name', message: 'bad' });
  });

  it('an unknown code of a newer server stays an ApiError with code unknown_code and keeps the raw code', () => {
    const error = apiErrorFrom(409, { error: { code: 'brand_new', message: 'm' } });
    expect(error.code).toBe('unknown_code');
    expect(error.rawCode).toBe('brand_new');
    expect(error.status).toBe(409);
  });

  it('malformed error bodies still give typed errors; 401 stays unauthenticated', () => {
    expect(apiErrorFrom(500, '<html>').code).toBe('invalid_response');
    expect(apiErrorFrom(500, { error: 5 }).code).toBe('invalid_response');
    expect(apiErrorFrom(401, undefined).code).toBe('unauthenticated');
    expect(apiErrorFrom(500, { error: { code: 'internal', message: 7 } }).message).toBe('HTTP 500');
  });

  it('retry classification: transient yes, client errors no', () => {
    expect(isRetryable(new NetworkError(new Error('x')))).toBe(true);
    expect(isRetryable(new TimeoutError(5))).toBe(true);
    expect(isRetryable(apiErrorFrom(503, { error: { code: 'unavailable', message: 'm' } }))).toBe(true);
    expect(isRetryable(apiErrorFrom(429, { error: { code: 'rate_limited', message: 'm' } }))).toBe(true);
    expect(isRetryable(apiErrorFrom(403, { error: { code: 'forbidden', message: 'm' } }))).toBe(false);
    expect(isRetryable(apiErrorFrom(404, { error: { code: 'not_found', message: 'm' } }))).toBe(false);
    expect(isRetryable(new AbortedError())).toBe(false);
  });

  it('a network failure is a NetworkError', async () => {
    const { client } = setup(() => { throw new TypeError('Failed to fetch'); });
    await expect(client.request({ path: '/x', parse: identity })).rejects.toBeInstanceOf(NetworkError);
  });
});

describe('response headers on ApiError', () => {
  function withHeaders(status: number, body: unknown, headers: Record<string, string>): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
  }

  it.each([400, 422, 429, 500, 503])('keeps the headers of a %i answer on the error', async (status) => {
    const { client } = setup(() => withHeaders(status, { error: { code: 'internal', message: 'm' } }, { 'X-Dozor-Attempts-Left': '2', 'X-Other': 'v' }), { newId: () => 'k' });
    const error = await client.request({ path: '/x', parse: identity }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    const headers = (error as ApiError).headers;
    expect(headers).toBeInstanceOf(Headers);
    expect(headers.get('x-dozor-attempts-left')).toBe('2');
    expect(headers.get('x-other')).toBe('v');
  });

  it('keeps the headers when the error body is malformed or not JSON', async () => {
    const { client } = setup(() => new Response('<html>', { status: 502, headers: { 'X-Trace': 't1' } }));
    const error = await client.request({ path: '/x', parse: identity }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'invalid_response', status: 502 });
    expect((error as ApiError).headers.get('x-trace')).toBe('t1');
  });

  it('a network failure has no response: NetworkError carries no headers, and an ApiError built without a response has an empty Headers', async () => {
    const { client } = setup(() => { throw new TypeError('Failed to fetch'); });
    const error = await client.request({ path: '/x', parse: identity }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect('headers' in (error as NetworkError)).toBe(false);
    expect(attemptsLeftOf(error)).toBeNull();
    const bare = apiErrorFrom(500, { error: { code: 'internal', message: 'm' } });
    expect(bare.headers).toBeInstanceOf(Headers);
    expect([...bare.headers.keys()]).toEqual([]);
  });

  it('attemptsLeftOf reads x-dozor-attempts-left from a real client error', async () => {
    const { client } = setup(() => withHeaders(422, { error: { code: 'invalid_code', message: 'wrong' } }, { 'x-dozor-attempts-left': '3' }));
    const error = await client.request({ path: '/x', parse: identity }).catch((e: unknown) => e);
    expect(attemptsLeftOf(error)).toBe(3);
  });

  it('attemptsLeftOf is null when the server sent no header or another code', async () => {
    const plain = setup(() => json(422, { error: { code: 'invalid_code', message: 'wrong' } }));
    expect(attemptsLeftOf(await plain.client.request({ path: '/x', parse: identity }).catch((e: unknown) => e))).toBeNull();
    const other = setup(() => withHeaders(422, { error: { code: 'validation_failed', message: 'm' } }, { 'x-dozor-attempts-left': '3' }));
    expect(attemptsLeftOf(await other.client.request({ path: '/x', parse: identity }).catch((e: unknown) => e))).toBeNull();
  });
});

describe('timeouts and abort', () => {
  const hang = ({ init }: FetchArgs): Promise<Response> =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')); });
    });

  it('a request that takes longer than timeoutMs becomes a TimeoutError, and not a moment earlier', async () => {
    vi.useFakeTimers();
    const { client } = setup(hang);
    let settled = false;
    const result = client.request({ path: '/x', timeoutMs: 1000, parse: identity }).catch((e: unknown) => e).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBeInstanceOf(TimeoutError);
  });

  it('the caller aborting gives AbortedError, not a timeout or a network error', async () => {
    const { client } = setup(hang);
    const controller = new AbortController();
    const result = client.request({ path: '/x', signal: controller.signal, parse: identity }).catch((e: unknown) => e);
    controller.abort();
    expect(await result).toBeInstanceOf(AbortedError);
  });

  it('an already aborted signal never reaches fetch', async () => {
    const { client, calls } = setup(() => json(200, {}));
    const controller = new AbortController();
    controller.abort();
    await expect(client.request({ path: '/x', signal: controller.signal, parse: identity })).rejects.toBeInstanceOf(AbortedError);
    expect(calls).toHaveLength(0);
  });
});

describe('401 without loops', () => {
  const unauth = (): Response => json(401, { error: { code: 'unauthenticated', message: 'no session' } });

  it('fires the handler once for many parallel 401s, and again only after the session is re-established', async () => {
    const onUnauthenticated = vi.fn();
    const { client } = setup(unauth, { onUnauthenticated });
    await Promise.all(Array.from({ length: 5 }, () => client.request({ path: '/x', parse: identity }).catch(() => undefined)));
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
    await client.request({ path: '/x', parse: identity }).catch(() => undefined);
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
    client.resetSession();
    await client.request({ path: '/x', parse: identity }).catch(() => undefined);
    expect(onUnauthenticated).toHaveBeenCalledTimes(2);
  });

  it('a LATE 401 of the old session does not sign the new session out', async () => {
    const onUnauthenticated = vi.fn();
    const releases: Array<() => void> = [];
    const { client } = setup(
      () => new Promise<Response>((resolve) => { releases.push(() => { resolve(unauth()); }); }),
      { onUnauthenticated },
    );
    const slow = client.request({ path: '/slow', parse: identity }).catch(() => undefined);
    const fast = client.request({ path: '/fast', parse: identity }).catch(() => undefined);
    releases[1]?.();
    await fast;
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
    client.resetSession();
    // the user signed in again; now the slow request of the OLD session comes back with its 401
    releases[0]?.();
    await slow;
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
    // a request that starts after the sign-in and gets a 401 does count
    const fresh = client.request({ path: '/fresh', parse: identity }).catch(() => undefined);
    releases[2]?.();
    await fresh;
    expect(onUnauthenticated).toHaveBeenCalledTimes(2);
  });

  it('never retries a 401 by itself (one fetch per request)', async () => {
    const { client, calls } = setup(unauth, { onUnauthenticated: () => undefined });
    await client.request({ path: '/x', parse: identity }).catch(() => undefined);
    expect(calls).toHaveLength(1);
  });

  it('a 401 with another code (wrong password) is an ordinary error and does not fire the handler', async () => {
    const onUnauthenticated = vi.fn();
    const { client } = setup(() => json(401, { error: { code: 'invalid_credentials', message: 'x' } }), { onUnauthenticated });
    await expect(client.request({ method: 'POST', path: '/auth/login', idempotencyKey: KEY, parse: identity })).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(onUnauthenticated).not.toHaveBeenCalled();
  });

  it('skipUnauthenticatedHandler: the session probe 401 is an answer, not a lost session', async () => {
    const onUnauthenticated = vi.fn();
    const { client } = setup(unauth, { onUnauthenticated });
    await expect(client.request({ path: '/me', skipUnauthenticatedHandler: true, parse: identity })).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(onUnauthenticated).not.toHaveBeenCalled();
  });

  it('403 does not fire it either', async () => {
    const onUnauthenticated = vi.fn();
    const { client } = setup(() => json(403, { error: { code: 'forbidden', message: 'x' } }), { onUnauthenticated });
    await client.request({ path: '/x', parse: identity }).catch(() => undefined);
    expect(onUnauthenticated).not.toHaveBeenCalled();
  });
});

describe('outcome of an unsafe request that is not known', () => {
  const hang = ({ init }: FetchArgs): Promise<Response> =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')); });
    });

  it('a POST that times out, loses the connection or gets an unreadable 2xx answer MAY have been applied; a GET never', async () => {
    vi.useFakeTimers();
    const slow = setup(hang);
    const timedOut = slow.client.request({ method: 'POST', path: '/x', idempotencyKey: KEY, timeoutMs: 100, parse: identity }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(100);
    expect(await timedOut).toMatchObject({ name: 'TimeoutError', mayHaveBeenApplied: true });
    const getTimedOut = slow.client.request({ path: '/x', timeoutMs: 100, parse: identity }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(100);
    expect(await getTimedOut).toMatchObject({ name: 'TimeoutError', mayHaveBeenApplied: false });
    vi.useRealTimers();

    const offline = setup(() => { throw new TypeError('Failed to fetch'); });
    expect(await offline.client.request({ method: 'DELETE', path: '/x', parse: identity }).catch((e: unknown) => e)).toMatchObject({ name: 'NetworkError', mayHaveBeenApplied: true });
    expect(await offline.client.request({ path: '/x', parse: identity }).catch((e: unknown) => e)).toMatchObject({ mayHaveBeenApplied: false });

    const unreadable = setup(() => json(201, { surprise: true }));
    const error = await unreadable.client.request({ method: 'POST', path: '/x', idempotencyKey: KEY, parse: () => { throw new TypeError('shape'); } }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ApiError', code: 'invalid_response', mayHaveBeenApplied: true });
    expect(error instanceof Error ? error.cause : null).toBeInstanceOf(TypeError);
  });

  // R2-1: the foundation's own bootstrap parser throws ApiError(invalid_response); features copy that style. A POST whose 2xx answer
  // fails to parse that way has still been applied, so the key must not be renewed.
  it('a parser that throws an ApiError of its own on a 2xx answer of a POST still marks it "may have been applied"', async () => {
    const { client } = setup(() => json(201, { odd: true }));
    const parser = () => { throw new ApiError({ code: 'invalid_response', status: 200, message: 'unexpected shape' }); };
    const post = await client.request({ method: 'POST', path: '/x', idempotencyKey: KEY, parse: parser }).catch((e: unknown) => e);
    expect(post).toMatchObject({ name: 'ApiError', code: 'invalid_response', mayHaveBeenApplied: true });
    expect(keyIsSettled(post)).toBe(false);
    const get = await client.request({ path: '/x', parse: parser }).catch((e: unknown) => e);
    expect(get).toMatchObject({ mayHaveBeenApplied: false });
  });

  it('408 and 5xx are not settled (a gateway gave up waiting: the request may have been processed)', () => {
    expect(keyIsSettled(new ApiError({ code: 'unavailable', status: 408, message: 'm' }))).toBe(false);
    expect(keyIsSettled(new ApiError({ code: 'unavailable', status: 503, message: 'm' }))).toBe(false);
    expect(keyIsSettled(new ApiError({ code: 'validation_failed', status: 400, message: 'm' }))).toBe(true);
  });

  it('keyIsSettled: renew the key only when the action is known to be over', () => {
    expect(keyIsSettled()).toBe(true);
    expect(keyIsSettled(new ApiError({ code: 'validation_failed', status: 422, message: 'm' }))).toBe(true);
    expect(keyIsSettled(new ApiError({ code: 'idempotency_in_progress', status: 409, message: 'm' }))).toBe(false);
    expect(keyIsSettled(new ApiError({ code: 'internal', status: 500, message: 'm' }))).toBe(false);
    expect(keyIsSettled(new ApiError({ code: 'invalid_response', status: 201, message: 'm', mayHaveBeenApplied: true }))).toBe(false);
    expect(keyIsSettled(new TimeoutError(1, true))).toBe(false);
    expect(keyIsSettled(new NetworkError(new Error('x'), true))).toBe(false);
  });
});

describe('browsers without AbortSignal.any', () => {
  it('the request still works and still aborts', async () => {
    const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
    try {
      const { client } = setup(({ init }) => new Promise<Response>((resolve, reject) => {
        init.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')); });
        setTimeout(() => { resolve(json(200, { ok: 1 })); }, 20);
      }));
      await expect(client.request({ path: '/x', parse: identity })).resolves.toEqual({ ok: 1 });
      const controller = new AbortController();
      const pending = client.request({ path: '/x', signal: controller.signal, parse: identity }).catch((e: unknown) => e);
      controller.abort();
      expect(await pending).toBeInstanceOf(AbortedError);
    } finally {
      if (original) Object.defineProperty(AbortSignal, 'any', original);
    }
  });
});

// R2-2: nothing that was asked under a session that is over may be delivered, not even a 200
describe('answers of a session that is over', () => {
  it('a 200 that arrives after sign-out (endSession) or after another sign-in (resetSession) is dropped, not handed to the caller', async () => {
    const releases: Array<() => void> = [];
    const { client } = setup(() => new Promise<Response>((resolve) => { releases.push(() => { resolve(json(200, { owner: 'alice' })); }); }));
    const onSuccess = vi.fn();
    const beforeSignOut = client.request({ method: 'POST', path: '/x', idempotencyKey: KEY, parse: identity }).then(onSuccess, (e: unknown) => e);
    client.endSession();
    releases[0]?.();
    expect(await beforeSignOut).toBeInstanceOf(AbortedError);
    expect(onSuccess).not.toHaveBeenCalled();

    const beforeSignIn = client.request({ path: '/y', parse: identity }).then(onSuccess, (e: unknown) => e);
    client.resetSession();
    releases[1]?.();
    expect(await beforeSignIn).toBeInstanceOf(AbortedError);
    expect(onSuccess).not.toHaveBeenCalled();

    const fresh = client.request({ path: '/z', parse: identity });
    releases[2]?.();
    await expect(fresh).resolves.toEqual({ owner: 'alice' });
  });

  it('an error answer of the old session (a 500, a 403) is dropped the same way', async () => {
    const releases: Array<() => void> = [];
    const { client } = setup(() => new Promise<Response>((resolve) => { releases.push(() => { resolve(json(500, { error: { code: 'internal', message: 'm' } })); }); }));
    const pending = client.request({ path: '/x', parse: identity }).catch((e: unknown) => e);
    client.endSession();
    releases[0]?.();
    expect(await pending).toBeInstanceOf(AbortedError);
  });
});

describe('no tokens in browser storage', () => {
  it('the client never touches localStorage or sessionStorage', async () => {
    const get = vi.spyOn(Storage.prototype, 'getItem');
    const set = vi.spyOn(Storage.prototype, 'setItem');
    const { client } = setup(() => json(200, {}));
    await client.request({ method: 'POST', path: '/x', idempotencyKey: KEY, parse: identity });
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    get.mockRestore();
    set.mockRestore();
  });
});

describe('csrf strategies', () => {
  it('custom-header sends the constant header on unsafe methods only', () => {
    const csrf = { strategy: 'custom-header', headerName: 'X-Dozor-Client', value: 'web' } as const;
    expect(csrfHeaders(csrf, 'POST', '')).toEqual({ 'X-Dozor-Client': 'web' });
    expect(csrfHeaders(csrf, 'get', '')).toEqual({});
  });

  it('none sends nothing', () => {
    expect(csrfHeaders({ strategy: 'none' }, 'POST', '')).toEqual({});
  });

  // D1 (T-374): the API checks Sec-Fetch-Site / Origin, which the browser sets on a same-origin fetch; it never sets a CSRF cookie.
  it('the panel ships with fetch-metadata, the strategy of the API (no dozor_csrf cookie expected)', () => {
    expect(API_ASSUMPTIONS.csrf).toEqual({ strategy: 'fetch-metadata' });
  });

  it('fetch-metadata (what the API checks) needs no cookie and adds no header, for every unsafe method', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'get']) expect(csrfHeaders({ strategy: 'fetch-metadata' }, method, ''), method).toEqual({});
  });

  it('fetch-metadata: a POST without any cookie is SENT, same-origin with credentials, and carries no CSRF header', async () => {
    const { client, calls } = setup(() => json(201, { id: 1 }), { csrf: { strategy: 'fetch-metadata' }, cookies: () => '' });
    await expect(client.request({ method: 'POST', path: '/auth/signup', body: { a: 1 }, idempotencyKey: KEY, parse: identity })).resolves.toEqual({ id: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/v1/auth/signup');
    expect(calls[0]?.init.credentials).toBe('same-origin');
    expect(Object.keys(headersOf(calls[0])).sort()).toEqual(['Accept', 'Content-Type', 'Idempotency-Key']);
  });

  it('readCookie finds the exact name, not a suffix, and survives bad escapes', () => {
    expect(readCookie('x_dozor_csrf=bad; dozor_csrf=ok', 'dozor_csrf')).toBe('ok');
    expect(readCookie('dozor_csrf=%E0%A4%A', 'dozor_csrf')).toBe('%E0%A4%A');
    expect(readCookie('', 'dozor_csrf')).toBeUndefined();
  });

  it('an empty token is as bad as a missing one', () => {
    expect(() => csrfHeaders({ strategy: 'double-submit', cookieName: 'c', headerName: 'h' }, 'POST', 'c=')).toThrow(MissingCsrfTokenError);
  });

  it('ApiError carries the code', () => {
    const e = new ApiError({ code: 'forbidden', status: 403, message: 'm' });
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('forbidden');
  });
});

describe('X-Dozor-Org (D3, T-374): the company of the shell on paths without {org}', () => {
  const ORG = '0193b3a0-0000-7000-8000-00000000000a';

  it('companyHeaders: every company path without {org} gets it; /orgs/{org} and below do not; account routes never do', () => {
    for (const path of ['/environments', '/services/s1/checks', '/me/notification-rules', '/me/shift', '/me/swap-requests', '/telegram/problems', '/checks/c1/heartbeat-url', '/orgs/', '/organisations/x', '/alert-rules']) {
      expect(companyHeaders(path, ORG), path).toEqual({ [ORG_HEADER]: ORG });
    }
    for (const path of ['/orgs/acme', `/orgs/${ORG}`, '/orgs/acme/members', '/orgs/acme/invites/i1/resend']) expect(companyHeaders(path, ORG), path).toEqual({});
    // the account (role user or none): /me and its personal routes, POST /orgs (creates one), sign-in, invites, heartbeats, webhooks
    for (const path of ['/me', '/me?x=1', '/me/orgs', '/me/sessions', '/me/sessions/s1', '/me/mfa/setup', '/me/devices', '/me/pairing-code', '/me/password', '/me/telegram/link', '/orgs', '/auth/login', '/auth/oauth/google/callback', '/invites/t1/accept', '/heartbeat/t1/fail', '/telegram/webhook/b1']) {
      expect(isAccountPath(path), path).toBe(true);
      expect(companyHeaders(path, ORG), path).toEqual({});
    }
    expect(ORG_HEADER).toBe('X-Dozor-Org');
  });

  it('isAccountPath matches the contracts exactly: every endpoint of role user or none, and no company endpoint', () => {
    const all = [auth, me, orgs, environments, services, checks, secrets, agents, heartbeat, incidents, analytics, maintenance, oncall, policies, alerting, channels, routes, templates, digest, slo, deploys, statusPages, publicApi, imports, telegram].flat();
    const api = all.filter((e) => e.path.startsWith('/api/v1/'));
    expect(api.length).toBeGreaterThan(100);
    for (const e of api) {
      const path = e.path.slice('/api/v1'.length).replace(/\{[^}]+\}/g, 'x1');
      expect(isAccountPath(path), `${e.method} ${e.path} (${String(e.minRole)})`).toBe(e.minRole === null || e.minRole === 'user');
    }
  });

  it('no company (a fresh account) or an empty id: no header at all, never an empty one', () => {
    expect(companyHeaders('/environments', null)).toEqual({});
    expect(companyHeaders('/environments', '')).toEqual({});
  });

  it('is sent on GET and unsafe calls from the current company, read when the call starts', async () => {
    let company: string | null = ORG;
    const { client, calls } = setup(() => json(200, {}), { company: () => company });
    await client.request({ path: '/environments', parse: identity });
    await client.request({ method: 'DELETE', path: '/channels/c1', parse: identity });
    await client.request({ path: '/orgs/acme/members', parse: identity });
    company = 'b-company';
    await client.request({ method: 'POST', path: '/services', idempotencyKey: KEY, parse: identity });
    company = null;
    await client.request({ path: '/me', parse: identity });
    expect(calls.map((c) => headersOf(c)[ORG_HEADER])).toEqual([ORG, ORG, undefined, 'b-company', undefined]);
  });

  it('without the option (sign-in pages, tests) nothing is sent', async () => {
    const { client, calls } = setup(() => json(200, {}));
    await client.request({ path: '/environments', parse: identity });
    expect(headersOf(calls[0])[ORG_HEADER]).toBeUndefined();
  });

  it('the single 429 retry keeps the company of the first try, even after a switch', async () => {
    vi.useFakeTimers();
    let company = ORG;
    let n = 0;
    const limited = new Response(JSON.stringify({ error: { code: 'rate_limited', message: 'm' } }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } });
    const { client, calls } = setup(() => (++n === 1 ? limited : json(200, { ok: 1 })), { company: () => company });
    const result = client.request({ method: 'POST', path: '/services', idempotencyKey: KEY, parse: identity });
    await vi.advanceTimersByTimeAsync(0);
    company = 'b-company';
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toEqual({ ok: 1 });
    expect(calls.map((c) => headersOf(c)[ORG_HEADER])).toEqual([ORG, ORG]);
  });
});

describe('forCompany (T-374 review): the company of the screen, never the one the shell has moved to', () => {
  const A = '0193b3a0-0000-7000-8000-00000000000a';
  const B = '0193b3a0-0000-7000-8000-00000000000b';

  it('sends its own company, one view per company, and refuses to be bound twice', async () => {
    let company: string | null = A;
    const { client, calls } = setup(() => json(200, {}), { company: () => company });
    const ofA = client.forCompany(A);
    expect(client.forCompany(A)).toBe(ofA);
    expect(client.forCompany(B)).not.toBe(ofA);
    await ofA.request({ path: '/incidents', parse: identity });
    company = B;
    await client.forCompany(B).request({ path: '/incidents', parse: identity });
    expect(calls.map((c) => headersOf(c)[ORG_HEADER])).toEqual([A, B]);
    expect(() => ofA.forCompany(B)).toThrow();
  });

  it('after the switch a company route of the view left behind is not sent at all, GET or unsafe', async () => {
    let company: string | null = A;
    const { client, calls } = setup(() => json(200, {}), { company: () => company });
    const ofA = client.forCompany(A);
    company = B;
    await expect(ofA.request({ path: '/incidents', parse: identity })).rejects.toBeInstanceOf(AbortedError);
    await expect(ofA.request({ method: 'POST', path: '/services', idempotencyKey: KEY, parse: identity })).rejects.toBeInstanceOf(AbortedError);
    expect(calls).toHaveLength(0);
    // account routes and paths that name their company carry no header: they still go out
    await ofA.request({ path: '/me', parse: identity });
    await ofA.request({ path: `/orgs/${A}/members`, parse: identity });
    expect(calls.map((c) => [c.url, headersOf(c)[ORG_HEADER]])).toEqual([['/api/v1/me', undefined], [`/api/v1/orgs/${A}/members`, undefined]]);
    // back on A, the view of A works again
    company = A;
    await ofA.request({ path: '/incidents', parse: identity });
    expect(headersOf(calls[2])[ORG_HEADER]).toBe(A);
  });

  it('the view of no company (a fresh account) asks no company route once a company exists', async () => {
    let company: string | null = null;
    const { client, calls } = setup(() => json(200, {}), { company: () => company });
    const none = client.forCompany(null);
    await none.request({ path: '/environments', parse: identity });
    company = A;
    await expect(none.request({ path: '/environments', parse: identity })).rejects.toBeInstanceOf(AbortedError);
    expect(calls.map((c) => headersOf(c)[ORG_HEADER])).toEqual([undefined]);
  });

  it('shares the session with the root: endSession drops the answer of a view, a 401 fires the handler once for all', async () => {
    let fired = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const unauthorised = () => json(401, { error: { code: 'unauthenticated', message: 'm' } });
    const { client } = setup(async ({ url }) => { if (url.endsWith('/slow')) await gate; return url.endsWith('/slow') ? json(200, { ok: 1 }) : unauthorised(); }, { company: () => A, onUnauthenticated: () => { fired += 1; } });
    const ofA = client.forCompany(A);
    const slow = ofA.request({ path: '/slow', parse: identity });
    client.endSession();
    release();
    await expect(slow).rejects.toBeInstanceOf(AbortedError);
    client.resetSession();
    await expect(ofA.request({ path: '/x', parse: identity })).rejects.toBeInstanceOf(ApiError);
    await expect(client.request({ path: '/x', parse: identity })).rejects.toBeInstanceOf(ApiError);
    expect(fired).toBe(1);
  });
});

describe('ApiClient 429 rate_limited retry', () => {
  const limited = (retryAfter?: string, code = 'rate_limited'): Response =>
    new Response(JSON.stringify({ error: { code, message: 'm' } }), {
      status: 429,
      headers: { 'Content-Type': 'application/json', ...(retryAfter === undefined ? {} : { 'Retry-After': retryAfter }) },
    });
  const post = (client: ApiClient) => client.request({ method: 'POST', path: '/x', idempotencyKey: KEY, parse: identity });

  it('429 then 200: one retry after Retry-After with the same key, success', async () => {
    vi.useFakeTimers();
    let n = 0;
    const { client, calls } = setup(() => (++n === 1 ? limited('3') : json(200, { ok: 1 })));
    const result = post(client);
    await vi.advanceTimersByTimeAsync(2999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ ok: 1 });
    expect(calls).toHaveLength(2);
    expect(headersOf(calls[1])['Idempotency-Key']).toBe(KEY);
    expect(headersOf(calls[0])['Idempotency-Key']).toBe(KEY);
  });

  it('429 twice: the error surfaces after exactly one retry', async () => {
    vi.useFakeTimers();
    const { client, calls } = setup(() => limited('1'));
    const result = post(client);
    const assertion = expect(result).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
    await vi.advanceTimersByTimeAsync(5000);
    await assertion;
    expect(calls).toHaveLength(2);
  });

  it('a missing or invalid Retry-After waits 1 s; a huge one is cut to 10 s', async () => {
    for (const [header, ms] of [[undefined, 1000], ['soon', 1000], ['-5', 1000], ['3600', 10_000]] as const) {
      vi.useFakeTimers();
      let n = 0;
      const { client, calls } = setup(() => (++n === 1 ? limited(header) : json(200, {})));
      const result = post(client);
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(calls, String(header)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(calls, String(header)).toHaveLength(2);
      vi.useRealTimers();
    }
  });

  it('429 with another code, 500 and 409 are not retried', async () => {
    for (const make of [() => limited('1', 'forbidden'), () => json(500, { error: { code: 'internal', message: 'm' } }), () => json(409, { error: { code: 'conflict', message: 'm' } })]) {
      const { client, calls } = setup(make);
      await expect(post(client)).rejects.toBeInstanceOf(ApiError);
      expect(calls).toHaveLength(1);
    }
  });

  it('a caller abort during the wait ends it without a second request', async () => {
    vi.useFakeTimers();
    const { client, calls } = setup(() => limited('5'));
    const ctl = new AbortController();
    const result = client.request({ method: 'POST', path: '/x', idempotencyKey: KEY, signal: ctl.signal, parse: identity });
    const assertion = expect(result).rejects.toBeInstanceOf(AbortedError);
    await vi.advanceTimersByTimeAsync(1000);
    ctl.abort();
    await assertion;
    expect(calls).toHaveLength(1);
  });

  it('endSession during the wait: AbortedError, no second request', async () => {
    vi.useFakeTimers();
    const { client, calls } = setup(() => limited('2'));
    const result = post(client);
    const assertion = expect(result).rejects.toBeInstanceOf(AbortedError);
    await vi.advanceTimersByTimeAsync(1000);
    client.endSession();
    await vi.advanceTimersByTimeAsync(2000);
    await assertion;
    expect(calls).toHaveLength(1);
  });

  it('Retry-After 0 or 0.0 waits at least 250 ms', async () => {
    for (const header of ['0', '0.0']) {
      vi.useFakeTimers();
      let n = 0;
      const { client, calls } = setup(() => (++n === 1 ? limited(header) : json(200, {})));
      const result = post(client);
      await vi.advanceTimersByTimeAsync(249);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(calls).toHaveLength(2);
      vi.useRealTimers();
    }
  });

  it('PUT, PATCH and DELETE are retried, GET is not', async () => {
    for (const method of ['PUT', 'PATCH', 'DELETE', 'GET'] as const) {
      vi.useFakeTimers();
      let n = 0;
      const { client, calls } = setup(() => (++n === 1 ? limited('1') : json(200, {})));
      const result = client.request({ method, path: '/x', parse: identity });
      const settled = result.then(() => 'ok', () => 'err');
      await vi.advanceTimersByTimeAsync(1000);
      expect(await settled, method).toBe(method === 'GET' ? 'err' : 'ok');
      expect(calls, method).toHaveLength(method === 'GET' ? 1 : 2);
      vi.useRealTimers();
    }
  });

  it('429 without Retry-After twice: 2 calls, then the error', async () => {
    vi.useFakeTimers();
    const { client, calls } = setup(() => limited());
    const assertion = expect(post(client)).rejects.toMatchObject({ status: 429 });
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    expect(calls).toHaveLength(2);
  });
});
