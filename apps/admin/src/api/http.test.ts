import { afterEach, describe, expect, it, vi } from 'vitest';
import { FAKE_ORG } from './fake';
import { codeOfStatus, conflictCode, createHttpAdminApi, MAX_ANSWER_CHARS } from './http';
import { AdminApiError, type AdminApiErrorCode, type SignupFlag } from './types';

const KEY = `dz_op_${'A'.repeat(43)}`;
const ORG = FAKE_ORG.scanner;

interface Seen {
  readonly url: string;
  readonly init: RequestInit;
}

function stub(answer: () => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    seen.push({ url: input instanceof Request ? input.url : String(input), init: init ?? {} });
    return Promise.resolve(answer());
  });
  return { seen, fetch };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

async function codeOf(promise: Promise<unknown>): Promise<AdminApiErrorCode | 'no error'> {
  try {
    await promise;
    return 'no error';
  } catch (error) {
    if (error instanceof AdminApiError) return error.code;
    throw error;
  }
}

const header = (init: RequestInit, name: string): string | null => new Headers(init.headers).get(name);

afterEach(() => {
  vi.useRealTimers();
});

describe('the requests of the operator API', () => {
  it('reads every route of T-198 with the Bearer credential, no cookie, no cache, no redirect', async () => {
    const { seen, fetch } = stub(() => json({ ok: true }));
    const api = createHttpAdminApi({ fetch });
    const request = { credential: KEY };
    await api.health(request);
    await api.limits(request, ORG);
    await api.regions(request);
    await api.companies(request, { region: 'all' });
    await api.signups(request, {});
    await api.abuseFlags(request);
    expect(seen.map((s) => `${s.init.method ?? ''} ${s.url}`)).toEqual([
      'GET /api/admin/v1/health',
      `GET /api/admin/v1/companies/${ORG}/limits`,
      'GET /api/admin/v1/regions',
      'GET /api/admin/v1/companies?region=all',
      'GET /api/admin/v1/signups',
      'GET /api/admin/v1/abuse-flags',
    ]);
    for (const { init, url } of seen) {
      expect(header(init, 'authorization')).toBe(`Bearer ${KEY}`);
      expect(init.credentials).toBe('omit');
      expect(init.cache).toBe('no-store');
      expect(init.redirect).toBe('error');
      expect(init.referrerPolicy).toBe('no-referrer');
      expect(header(init, 'cookie')).toBeNull();
      // The credential never goes into the URL.
      expect(url).not.toContain('dz_op_');
    }
  });

  it('passes region, cursor and limit as the contract names them', async () => {
    const { seen, fetch } = stub(() => json({}));
    const api = createHttpAdminApi({ fetch, baseUrl: 'https://admin.example' });
    await api.companies({ credential: KEY }, { region: 'eu', cursor: ORG, limit: 500 });
    await api.signups({ credential: KEY }, { cursor: null, limit: 1 });
    const first = new URL(seen[0]?.url ?? '');
    expect(first.origin + first.pathname).toBe('https://admin.example/api/admin/v1/companies');
    expect(Object.fromEntries(first.searchParams)).toEqual({ region: 'eu', cursor: ORG, limit: '500' });
    expect(seen[1]?.url).toBe('https://admin.example/api/admin/v1/signups?limit=1');
  });

  it('refuses query values off the contract before any request', async () => {
    const { fetch } = stub(() => json({}));
    const api = createHttpAdminApi({ fetch });
    const request = { credential: KEY };
    for (const limit of [0, 501, 1.5, NaN, -1]) expect(await codeOf(api.companies(request, { region: 'all', limit }))).toBe('invalid_request');
    for (const cursor of ['x', `${ORG}&limit=1`, '']) expect(await codeOf(api.signups(request, { cursor }))).toBe('invalid_request');
    expect(await codeOf(api.companies(request, { region: 'mars' as 'all' }))).toBe('invalid_request');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('opens and clears a flag with PUT and DELETE on the company path', async () => {
    const { seen, fetch } = stub(() => new Response(null, { status: 204 }));
    const api = createHttpAdminApi({ fetch });
    await api.setFlag({ credential: KEY }, { org: ORG, flag: 'port_scan' });
    await api.clearFlag({ credential: KEY }, { org: ORG.toUpperCase(), flag: 'check_burst' });
    expect(seen.map((s) => `${s.init.method ?? ''} ${s.url}`)).toEqual([
      `PUT /api/admin/v1/companies/${ORG}/flags/port_scan`,
      `DELETE /api/admin/v1/companies/${ORG}/flags/check_burst`,
    ]);
    expect(seen.every((s) => s.init.body === undefined)).toBe(true);
  });

  it('never puts a value off the contract into the path of a change', async () => {
    const { fetch } = stub(() => new Response(null, { status: 204 }));
    const api = createHttpAdminApi({ fetch });
    for (const org of ['x', `${ORG}/../../health`, '']) expect(await codeOf(api.setFlag({ credential: KEY }, { org, flag: 'port_scan' }))).toBe('invalid_request');
    expect(await codeOf(api.clearFlag({ credential: KEY }, { org: ORG, flag: 'drop_table' as SignupFlag }))).toBe('invalid_request');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a malformed credential is never sent', async () => {
    const { fetch } = stub(() => json({}));
    const api = createHttpAdminApi({ fetch });
    for (const credential of ['', 'dz_op_short', `dz_at_${'A'.repeat(43)}`, `${KEY}\r\nX-Evil: 1`]) {
      expect(await codeOf(api.health({ credential }))).toBe('unauthenticated');
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('answers and errors', () => {
  it('maps the HTTP status to the fixed codes; the status decides, not the body', () => {
    expect(codeOfStatus(401)).toBe('unauthenticated');
    expect(codeOfStatus(404)).toBe('not_found');
    expect(codeOfStatus(403)).toBe('not_found');
    expect(codeOfStatus(409)).toBe('conflict');
    expect(codeOfStatus(429)).toBe('rate_limited');
    expect(codeOfStatus(400)).toBe('invalid_request');
    expect(codeOfStatus(422)).toBe('invalid_request');
    for (const status of [500, 502, 503, 504, 418]) expect(codeOfStatus(status)).toBe('unavailable');
  });

  it('turns the answers of T-198 into those codes', async () => {
    const cases: [number, unknown, AdminApiErrorCode][] = [
      [401, { error: { code: 'unauthenticated', message: 'x' } }, 'unauthenticated'],
      [404, { error: { code: 'not_found', message: 'x' } }, 'not_found'],
      [503, { error: { code: 'unavailable', message: 'x' } }, 'unavailable'],
      [500, 'not json', 'unavailable'],
      // A proxy page that claims success in its body is still a failure.
      [502, { ok: true }, 'unavailable'],
    ];
    for (const [status, body, code] of cases) {
      const api = createHttpAdminApi({ fetch: stub(() => json(body, status)).fetch });
      expect(await codeOf(api.health({ credential: KEY })), String(status)).toBe(code);
    }
  });

  it('409: set + invalid_state (a flag another operator cleared) is final; clear + conflict (raced writes) is the neutral one', async () => {
    const answer = (code: string) => () => json({ error: { code, message: 'the flag was cleared by another operator <b>x</b>' } }, 409);
    const set = createHttpAdminApi({ fetch: stub(answer('invalid_state')).fetch });
    expect(await codeOf(set.setFlag({ credential: KEY }, { org: ORG, flag: 'port_scan' }))).toBe('invalid_state');
    const clear = createHttpAdminApi({ fetch: stub(answer('conflict')).fetch });
    expect(await codeOf(clear.clearFlag({ credential: KEY }, { org: ORG, flag: 'port_scan' }))).toBe('conflict');
    const setRaced = createHttpAdminApi({ fetch: stub(answer('conflict')).fetch });
    expect(await codeOf(setRaced.setFlag({ credential: KEY }, { org: ORG, flag: 'port_scan' }))).toBe('conflict');
  });

  it('409: the code is read against a closed list; anything else is the neutral conflict; the message is never kept', async () => {
    const bodies = ['', 'not json', '{"error":{"code":"idempotency_conflict","message":"m"}}', '{"error":"invalid_state"}', '{"code":"invalid_state"}', `{"error":{"code":"invalid_state","pad":"${'x'.repeat(20_000)}"}}`];
    for (const body of bodies) {
      const api = createHttpAdminApi({ fetch: stub(() => new Response(body, { status: 409 })).fetch });
      expect(await codeOf(api.setFlag({ credential: KEY }, { org: ORG, flag: 'port_scan' })), body.slice(0, 40)).toBe('conflict');
    }
    expect(conflictCode('{"error":{"code":"invalid_state","message":"secret text"}}')).toBe('invalid_state');
    try {
      await createHttpAdminApi({ fetch: stub(() => json({ error: { code: 'invalid_state', message: 'secret text' } }, 409)).fetch }).health({ credential: KEY });
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ code: 'invalid_state' });
      expect(String(error)).not.toContain('secret text');
      expect(JSON.stringify(error)).not.toContain('secret text');
    }
  });

  it('only a 409 body is read: a 404 or 503 body claiming invalid_state does not change its code', async () => {
    for (const status of [404, 503]) {
      const api = createHttpAdminApi({ fetch: stub(() => json({ error: { code: 'invalid_state', message: 'x' } }, status)).fetch });
      expect(await codeOf(api.health({ credential: KEY }))).toBe(codeOfStatus(status));
    }
  });

  it('returns the parsed body of a success, nothing for DELETE', async () => {
    const body = { state: 'ok', components: [] };
    expect(await createHttpAdminApi({ fetch: stub(() => json(body)).fetch }).health({ credential: KEY })).toEqual(body);
    const cleared = await createHttpAdminApi({ fetch: stub(() => new Response(null, { status: 204 })).fetch }).clearFlag({ credential: KEY }, { org: ORG, flag: 'port_scan' });
    expect(cleared).toBeUndefined();
  });

  it('a success that is not JSON, or too large, is invalid_response', async () => {
    const notJson = createHttpAdminApi({ fetch: stub(() => new Response('<html>', { status: 200 })).fetch });
    expect(await codeOf(notJson.health({ credential: KEY }))).toBe('invalid_response');
    const empty = createHttpAdminApi({ fetch: stub(() => new Response('', { status: 200 })).fetch });
    expect(await codeOf(empty.health({ credential: KEY }))).toBe('invalid_response');
    const declared = createHttpAdminApi({ fetch: stub(() => json({}, 200, { 'content-length': String(MAX_ANSWER_CHARS + 1) })).fetch });
    expect(await codeOf(declared.health({ credential: KEY }))).toBe('invalid_response');
    const big = createHttpAdminApi({ fetch: stub(() => new Response(`"${'x'.repeat(MAX_ANSWER_CHARS)}"`, { status: 200 })).fetch });
    expect(await codeOf(big.health({ credential: KEY }))).toBe('invalid_response');
  });

  it('a network failure is unavailable, and the error carries neither the credential nor the server text', async () => {
    const api = createHttpAdminApi({ fetch: () => Promise.reject(new TypeError(`failed for ${KEY}`)) });
    try {
      await api.health({ credential: KEY });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AdminApiError);
      expect(error).toMatchObject({ code: 'unavailable' });
      expect(String(error)).not.toContain('dz_op_');
      expect(JSON.stringify(error)).not.toContain('dz_op_');
    }
  });

  it('an answer that does not come in time is unavailable', async () => {
    vi.useFakeTimers();
    const fetch = (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    const pending = codeOf(createHttpAdminApi({ fetch, timeoutMs: 1000 }).health({ credential: KEY }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toBe('unavailable');
  });

  it("the caller's cancel stays a cancel (not an error code shown to the operator)", async () => {
    const controller = new AbortController();
    const fetch = (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    const pending = createHttpAdminApi({ fetch }).health({ credential: KEY, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect(pending).rejects.not.toBeInstanceOf(AdminApiError);
    const already = new AbortController();
    already.abort();
    const spy = vi.fn(fetch);
    await expect(createHttpAdminApi({ fetch: spy }).health({ credential: KEY, signal: already.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(spy).not.toHaveBeenCalled();
  });
});
