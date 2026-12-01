import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient, isValidIdempotencyKey, type ApiClientOptions } from './client';
import { MissingCsrfTokenError, csrfHeaders, readCookie } from './csrf';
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
    newId: () => 'idem-1',
    ...extra,
  });
  return { client, calls };
}

function headersOf(call: FetchArgs | undefined): Record<string, string> {
  return (call?.init.headers ?? {}) as Record<string, string>;
}

const identity = (raw: unknown): unknown => raw;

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

  it('a POST carries the CSRF token from the cookie and a generated Idempotency-Key', async () => {
    const { client, calls } = setup(() => json(201, { id: 1 }));
    await client.request({ method: 'POST', path: '/x', body: { a: 1 }, parse: identity });
    const headers = headersOf(calls[0]);
    expect(headers['X-CSRF-Token']).toBe('tok en');
    expect(headers['Idempotency-Key']).toBe('idem-1');
    expect(headers['Content-Type']).toBe('application/json');
    expect(calls[0]?.init.body).toBe('{"a":1}');
  });

  it('keeps the caller-supplied Idempotency-Key and rejects an invalid one before sending', async () => {
    const { client, calls } = setup(() => json(200, {}));
    await client.request({ method: 'POST', path: '/x', idempotencyKey: 'my-key', parse: identity });
    expect(headersOf(calls[0])['Idempotency-Key']).toBe('my-key');
    await expect(client.request({ method: 'POST', path: '/x', idempotencyKey: 'bad key', parse: identity })).rejects.toBeInstanceOf(RangeError);
    await expect(client.request({ method: 'POST', path: '/x', idempotencyKey: 'k'.repeat(256), parse: identity })).rejects.toBeInstanceOf(RangeError);
    expect(calls).toHaveLength(1);
    expect(isValidIdempotencyKey('k'.repeat(255))).toBe(true);
    expect(isValidIdempotencyKey('')).toBe(false);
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
    await expect(client.request({ method: 'POST', path: '/x', parse: identity })).rejects.toBeInstanceOf(MissingCsrfTokenError);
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
    await expect(client.request({ path: '/x', parse: () => { throw new TypeError('shape'); } })).rejects.toThrow('shape');
  });

  it('a 200 that is not JSON is invalid_response', async () => {
    const { client } = setup(() => new Response('<html>', { status: 200 }));
    await expect(client.request({ path: '/x', parse: identity })).rejects.toMatchObject({ code: 'invalid_response' });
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

  it('never retries a 401 by itself (one fetch per request)', async () => {
    const { client, calls } = setup(unauth, { onUnauthenticated: () => undefined });
    await client.request({ path: '/x', parse: identity }).catch(() => undefined);
    expect(calls).toHaveLength(1);
  });

  it('a 401 with another code (wrong password) is an ordinary error and does not fire the handler', async () => {
    const onUnauthenticated = vi.fn();
    const { client } = setup(() => json(401, { error: { code: 'invalid_credentials', message: 'x' } }), { onUnauthenticated });
    await expect(client.request({ method: 'POST', path: '/auth/login', parse: identity })).rejects.toMatchObject({ code: 'invalid_credentials' });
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

describe('no tokens in browser storage', () => {
  it('the client never touches localStorage or sessionStorage', async () => {
    const get = vi.spyOn(Storage.prototype, 'getItem');
    const set = vi.spyOn(Storage.prototype, 'setItem');
    const { client } = setup(() => json(200, {}));
    await client.request({ method: 'POST', path: '/x', parse: identity });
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
