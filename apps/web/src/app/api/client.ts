import { isValidIdempotencyKey } from './contracts';
import { csrfHeaders, isSafeMethod, type CsrfStrategy } from './csrf';
import { AbortedError, ApiError, NetworkError, TimeoutError, apiErrorFrom } from './errors';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface ApiClientOptions {
  /** `/api/v1`: same origin, so the session cookie is SameSite and there is no CORS. A host (region) is the caller's parameter. */
  baseUrl: string;
  /** No default on purpose, see csrf.ts. */
  csrf: CsrfStrategy;
  /** Default timeout of a request; a request can override it. */
  timeoutMs?: number;
  /** Largest response body that is read, in bytes (default MAX_BODY_BYTES); a larger one is refused as an unreadable answer. */
  maxBodyBytes?: number;
  /** Called ONCE per signed-in period when the server says the session is gone (401 unauthenticated). */
  onUnauthenticated?: () => void;
  /**
   * T-382: called on every 403 `mfa_required` of the CURRENT session: a company requires two-factor authentication the person has not
   * switched on. The session stays (it is no 401); the handler sends the person to the setup (session/second-factor.ts).
   */
  onSecondFactorRequired?: () => void;
  fetch?: typeof fetch;
  /** Source of `document.cookie`; replaceable in tests. */
  cookies?: () => string;
  /**
   * The company the shell is on NOW (its id); null: none yet (a fresh account). The root client sends it as `X-Dozor-Org`, read when a
   * request starts; a client bound by forCompany() sends its own company and only while it is still this one (see forCompany).
   * The header goes on every company route that does not name the company itself (`/orgs/{org}...`), never on an account route
   * (isAccountPath), as the API asks (Q-46, T-374; apps/api/src/app/pipeline.ts ORG_HEADER).
   */
  company?: () => string | null;
  newId?: () => string;
}

interface BaseRequest<T> {
  path: string;
  query?: Readonly<Record<string, string | number | boolean | undefined>>;
  body?: unknown;
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  /** Validates the body (e.g. the tolerant client schema of the contracts). */
  parse: (raw: unknown) => T;
  /** 401 on this call is an ordinary answer (login, bootstrap), not a lost session: no global handler. */
  skipUnauthenticatedHandler?: boolean;
}

/**
 * A POST MUST bring its Idempotency-Key: one key per user ACTION, kept across retries of that action (see useActionKey).
 * A key made per call would run the action twice after a timeout, a lost connection or an answer that did not parse.
 */
export type RequestOptions<T> =
  | (BaseRequest<T> & { method?: 'GET' | 'PUT' | 'PATCH' | 'DELETE' })
  | (BaseRequest<T> & { method: 'POST'; idempotencyKey: string });

export const DEFAULT_TIMEOUT_MS = 15_000;

/** The header that names the company on a path without `{org}` (id or slug; the client sends the id). */
export const ORG_HEADER = 'X-Dozor-Org';
/** A path that names the company itself: `/orgs/{org}` and below (`POST /orgs`, which creates one, names none). */
const NAMES_COMPANY = /^\/orgs\/[^/?#]+(?:[/?#]|$)/;

/**
 * Routes of the account, not of a company: sign-in and the other routes without a session (role -), and the routes of the person
 * (role user: `/me`, its sessions, MFA, devices, pairing, password, Telegram link, `/me/orgs`, and `POST /orgs`, which creates one).
 * The API ignores the header there (pipeline.ts); the client does not send it, so it never names a company it has nothing to do with.
 * `/me/shift`, `/me/notification-rules` and `/me/swap-requests` are company routes (role viewer) and do get it. Kept equal to the
 * contracts by client.test.ts (every endpoint of @dozor/contracts with role user or none, and no other).
 */
const ACCOUNT_PATHS: readonly RegExp[] = [
  /^\/(?:auth|invites|heartbeat)\//,
  /^\/telegram\/webhook\//,
  /^\/orgs$/,
  /^\/me$/,
  /^\/me\/(?:orgs|sessions|mfa|devices|pairing-code|password|telegram)(?:\/|$)/,
];

/** Is `path` (without query) a route of the account rather than of a company? */
export function isAccountPath(path: string): boolean {
  const bare = path.split(/[?#]/, 1)[0] ?? path;
  return ACCOUNT_PATHS.some((r) => r.test(bare));
}

/** Does a request to `path` carry the company header (a company route that does not name its company)? */
function takesCompanyHeader(path: string): boolean {
  return !NAMES_COMPANY.test(path) && !isAccountPath(path);
}

/** The company header of a request to `path`: `company` on a company route without `{org}`, nothing otherwise. */
export function companyHeaders(path: string, company: string | null): Record<string, string> {
  if (company === null || company === '' || !takesCompanyHeader(path)) return {};
  return { [ORG_HEADER]: company };
}
/**
 * Cap of a response body: 5 MiB. The largest honest answer of the API is a page of a list (tens of KB; the contracts cap pages and
 * the search at 20 rows), so this is two orders of magnitude of headroom; it only stops a runaway or hostile body from filling memory.
 */
export const MAX_BODY_BYTES = 5 * 1024 * 1024;

export { isValidIdempotencyKey };

/** Longest wait before the single retry of a 429 `rate_limited`; a larger Retry-After is cut to this. */
export const MAX_RETRY_AFTER_MS = 10_000;
/** Wait when Retry-After is missing or not a number of seconds. */
export const DEFAULT_RETRY_AFTER_MS = 1_000;

/** Floor of the wait: a Retry-After of 0 must not make the retry immediate. */
export const MIN_RETRY_AFTER_MS = 250;

/** Integer (or decimal) seconds only. HTTP-date values are deliberately unsupported: the API sends integer seconds. */
function retryAfterMs(header: string | null): number {
  if (header === null || !/^\s*\d+(\.\d+)?\s*$/.test(header)) return DEFAULT_RETRY_AFTER_MS;
  return Math.max(MIN_RETRY_AFTER_MS, Math.min(Number(header) * 1000, MAX_RETRY_AFTER_MS));
}

/** Wait of a refused 429 `rate_limited` answer, by error (the refusal happened before the body was read: the action had no effect). */
const rateLimitWait = new WeakMap<ApiError, number>();

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) return reject(new AbortedError());
    const onAbort = () => { clearTimeout(timer); reject(new AbortedError()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** AbortSignal.any with a fallback for browsers without it. */
function anySignal(signals: readonly AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([...signals]);
  const controller = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      controller.abort();
      break;
    }
    s.addEventListener('abort', () => { controller.abort(); }, { once: true });
  }
  return controller.signal;
}

class BodyTooLarge extends Error {}

/** Reads the body as text but gives up past `max` bytes (the declared length is checked first, the stream while it is read). */
async function readCapped(response: Response, max: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    void response.body?.cancel().catch(() => undefined);
    throw new BodyTooLarge();
  }
  if (response.body === null) return response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      void reader.cancel().catch(() => undefined);
      throw new BodyTooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** State of the session, shared by the root client and every client bound by forCompany(). */
interface SessionGate {
  unauthenticatedFired: boolean;
  /** Bumped when a session starts: a 401 that belongs to an OLDER session must not sign the new one out. */
  epoch: number;
}

/** A client bound to a company: the company it sends, and the views of the root (one per company). */
type Binding = { kind: 'root'; views: Map<string | null, ApiClient> } | { kind: 'bound'; company: string | null };

export class ApiClient {
  private readonly opts: ApiClientOptions;
  private gate: SessionGate = { unauthenticatedFired: false, epoch: 0 };
  private binding: Binding = { kind: 'root', views: new Map() };

  constructor(options: ApiClientOptions) {
    this.opts = options;
  }

  /**
   * The client of a screen of `company` (useApi binds every feature to the company it renders): `X-Dozor-Org` is that company, taken
   * from the scope of the screen and so of its query keys, never from the session at the moment a request starts. A request of a
   * company route that starts once the shell is on ANOTHER company (a poll timer, a realtime refetch or a retry of a query of the
   * company left behind, fired after the switch but before React re-renders) is not sent at all: it fails with AbortedError, so an
   * answer of the new company is never written under a key of the old one. Account routes and `/orgs/{org}` paths are not affected.
   * One view per company (stable identity for memoised sources); the session state (resetSession, endSession, the 401 handler) is
   * shared with the root.
   */
  forCompany(company: string | null): ApiClient {
    if (this.binding.kind === 'bound') throw new Error('forCompany on a bound client');
    const known = this.binding.views.get(company);
    if (known !== undefined) return known;
    const view = new ApiClient(this.opts);
    view.gate = this.gate;
    view.binding = { kind: 'bound', company };
    this.binding.views.set(company, view);
    return view;
  }

  /** A session starts (sign-in, another account): answers of requests of the OLD session are dropped, the next 401 may fire the handler. */
  resetSession(): void {
    this.gate.unauthenticatedFired = false;
    this.gate.epoch += 1;
  }

  /** The session ends (sign-out, 401): nothing that was asked under it may be delivered any more, not even a 200. */
  endSession(): void {
    this.gate.epoch += 1;
  }

  /**
   * The company header of a request that starts now. Root: the current company. Bound: its own company, and nothing is sent when the
   * shell has moved to another company since (null when the request must not go out).
   */
  private companyOfRequest(path: string): Readonly<Record<string, string>> | null {
    const current = this.opts.company?.() ?? null;
    if (this.binding.kind === 'root') return companyHeaders(path, current);
    const own = this.binding.company;
    if (!takesCompanyHeader(path)) return {};
    if (this.opts.company !== undefined && own !== current) return null;
    return companyHeaders(path, own);
  }

  newIdempotencyKey(): string {
    return (this.opts.newId ?? (() => crypto.randomUUID()))();
  }

  /**
   * A mutation refused with 429 `rate_limited` (in-flight cap, refused before the body was read) is sent ONCE more after Retry-After,
   * with the same headers, so the same Idempotency-Key. Any other failure surfaces as it is.
   * One call can therefore take up to 2 x timeoutMs + 10 s (MAX_RETRY_AFTER_MS). A session change during the wait drops the retry.
   */
  async request<T>(options: RequestOptions<T>): Promise<T> {
    const epoch = this.gate.epoch;
    // Read ONCE per call: the single retry below goes to the same company even if the shell switched meanwhile.
    const company = this.companyOfRequest(options.path);
    // A company route asked by a screen of a company the shell has left: nothing is sent (see forCompany).
    if (company === null) throw new AbortedError();
    try {
      return await this.send(options, company);
    } catch (error) {
      const wait = error instanceof ApiError && error.status === 429 && error.code === 'rate_limited' ? rateLimitWait.get(error) : undefined;
      if (wait === undefined || isSafeMethod(options.method ?? 'GET')) throw error;
      await sleep(wait, options.signal);
      if (epoch !== this.gate.epoch) throw new AbortedError();
      return this.send(options, company);
    }
  }

  private async send<T>(options: RequestOptions<T>, company: Readonly<Record<string, string>>): Promise<T> {
    const method = options.method ?? 'GET';
    const unsafe = !isSafeMethod(method);
    const timeoutMs = options.timeoutMs ?? this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) throw new RangeError('timeoutMs must be a positive finite number');
    if (options.signal?.aborted === true) throw new AbortedError();

    const headers: Record<string, string> = { Accept: 'application/json', ...company };
    Object.assign(headers, csrfHeaders(this.opts.csrf, method, (this.opts.cookies ?? (() => document.cookie))()));
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    if (options.method === 'POST') {
      if (!isValidIdempotencyKey(options.idempotencyKey)) throw new RangeError('invalid Idempotency-Key');
      headers['Idempotency-Key'] = options.idempotencyKey;
    }

    const url = this.url(options.path, options.query);
    const epoch = this.gate.epoch;
    const timeout = new AbortController();
    const timer = setTimeout(() => { timeout.abort(); }, timeoutMs);

    try {
      const signal = anySignal(options.signal === undefined ? [timeout.signal] : [options.signal, timeout.signal]);
      let response: Response;
      try {
        response = await (this.opts.fetch ?? fetch)(url, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal,
        });
      } catch (error) {
        throw this.classify(error, options.signal, timeout.signal, timeoutMs, unsafe);
      }
      let parsed: unknown;
      try {
        parsed = await this.readBody(response, options.signal, timeout.signal, timeoutMs, unsafe);
      } catch (error) {
        // An answer (even an oversized or unreadable one) that belongs to a session that is over is dropped, not reported as a failure.
        if (epoch !== this.gate.epoch) throw new AbortedError();
        throw error;
      }
      // The answer belongs to a session that is over (signed out, or another account since): deliver nothing, not even a 200 whose
      // handler would write the old account's data into the new account's cache.
      if (epoch !== this.gate.epoch) throw new AbortedError();
      if (!response.ok) {
        const err = apiErrorFrom(response.status, parsed, response.headers);
        if (response.status === 429) rateLimitWait.set(err, retryAfterMs(response.headers.get('retry-after')));
        if (response.status === 401 && err.code === 'unauthenticated' && options.skipUnauthenticatedHandler !== true) {
          this.fireUnauthenticated(epoch);
        }
        // The epoch is current here (an answer of an older session was dropped above).
        if (response.status === 403 && err.code === 'mfa_required') this.opts.onSecondFactorRequired?.();
        throw err;
      }
      try {
        return options.parse(parsed);
      } catch (error) {
        // A 2xx the client cannot read: for an unsafe request the action may well have happened, WHATEVER the parser threw
        // (a parser may itself throw an ApiError, as the session bootstrap does).
        if (error instanceof ApiError) {
          if (!unsafe || error.mayHaveBeenApplied) throw error;
          throw new ApiError({ code: error.code, status: error.status, message: error.message, field: error.field, rawCode: error.rawCode, mayHaveBeenApplied: true, headers: error.headers, cause: error });
        }
        throw new ApiError({ code: 'invalid_response', status: response.status, message: 'the answer did not match the contract', mayHaveBeenApplied: unsafe, headers: response.headers, cause: error });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private classify(error: unknown, caller: AbortSignal | undefined, own: AbortSignal, timeoutMs: number, unsafe: boolean): Error {
    if (caller?.aborted === true) return new AbortedError();
    if (own.aborted) return new TimeoutError(timeoutMs, unsafe);
    return new NetworkError(error, unsafe);
  }

  private fireUnauthenticated(epoch: number): void {
    // A 401 of an older session (a slow request that started before the user signed in again) says nothing about this one.
    if (epoch !== this.gate.epoch) return;
    // Once: ten parallel queries that all get 401 must not trigger ten redirects, and a failing sign-in page must not loop.
    if (this.gate.unauthenticatedFired) return;
    this.gate.unauthenticatedFired = true;
    this.opts.onUnauthenticated?.();
  }

  private async readBody(response: Response, caller: AbortSignal | undefined, own: AbortSignal, timeoutMs: number, unsafe: boolean): Promise<unknown> {
    if (response.status === 204 || response.status === 205) return undefined;
    let text: string;
    const max = this.opts.maxBodyBytes ?? MAX_BODY_BYTES;
    try {
      text = await readCapped(response, max);
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        throw new ApiError({ code: 'invalid_response', status: response.status, message: `the answer is larger than ${max} bytes`, mayHaveBeenApplied: unsafe, headers: response.headers });
      }
      throw this.classify(error, caller, own, timeoutMs, unsafe);
    }
    if (text === '') return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      if (!response.ok) return undefined;
      throw new ApiError({ code: 'invalid_response', status: response.status, message: 'response is not JSON', mayHaveBeenApplied: unsafe, headers: response.headers });
    }
  }

  private url(path: string, query: BaseRequest<unknown>['query']): string {
    if (!path.startsWith('/')) throw new RangeError('path must start with "/"');
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) params.set(k, String(v));
    const qs = params.toString();
    return `${this.opts.baseUrl}${path}${qs === '' ? '' : `?${qs}`}`;
  }
}
