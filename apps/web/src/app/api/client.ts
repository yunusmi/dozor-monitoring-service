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
  /** Called ONCE per signed-in period when the server says the session is gone (401 unauthenticated). */
  onUnauthenticated?: () => void;
  fetch?: typeof fetch;
  /** Source of `document.cookie`; replaceable in tests. */
  cookies?: () => string;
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

export { isValidIdempotencyKey };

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

export class ApiClient {
  private readonly opts: ApiClientOptions;
  private unauthenticatedFired = false;
  /** Bumped when a session starts: a 401 that belongs to an OLDER session must not sign the new one out. */
  private epoch = 0;

  constructor(options: ApiClientOptions) {
    this.opts = options;
  }

  /** A session starts (sign-in, another account): answers of requests of the OLD session are dropped, the next 401 may fire the handler. */
  resetSession(): void {
    this.unauthenticatedFired = false;
    this.epoch += 1;
  }

  /** The session ends (sign-out, 401): nothing that was asked under it may be delivered any more, not even a 200. */
  endSession(): void {
    this.epoch += 1;
  }

  newIdempotencyKey(): string {
    return (this.opts.newId ?? (() => crypto.randomUUID()))();
  }

  async request<T>(options: RequestOptions<T>): Promise<T> {
    const method = options.method ?? 'GET';
    const unsafe = !isSafeMethod(method);
    const timeoutMs = options.timeoutMs ?? this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) throw new RangeError('timeoutMs must be a positive finite number');
    if (options.signal?.aborted === true) throw new AbortedError();

    const headers: Record<string, string> = { Accept: 'application/json' };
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
    const epoch = this.epoch;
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
      const parsed = await this.readBody(response, options.signal, timeout.signal, timeoutMs, unsafe);
      // The answer belongs to a session that is over (signed out, or another account since): deliver nothing, not even a 200 whose
      // handler would write the old account's data into the new account's cache.
      if (epoch !== this.epoch) throw new AbortedError();
      if (!response.ok) {
        const err = apiErrorFrom(response.status, parsed);
        if (response.status === 401 && err.code === 'unauthenticated' && options.skipUnauthenticatedHandler !== true) {
          this.fireUnauthenticated(epoch);
        }
        throw err;
      }
      try {
        return options.parse(parsed);
      } catch (error) {
        // A 2xx the client cannot read: for an unsafe request the action may well have happened, WHATEVER the parser threw
        // (a parser may itself throw an ApiError, as the session bootstrap does).
        if (error instanceof ApiError) {
          if (!unsafe || error.mayHaveBeenApplied) throw error;
          throw new ApiError({ code: error.code, status: error.status, message: error.message, field: error.field, rawCode: error.rawCode, mayHaveBeenApplied: true, cause: error });
        }
        throw new ApiError({ code: 'invalid_response', status: response.status, message: 'the answer did not match the contract', mayHaveBeenApplied: unsafe, cause: error });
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
    if (epoch !== this.epoch) return;
    // Once: ten parallel queries that all get 401 must not trigger ten redirects, and a failing sign-in page must not loop.
    if (this.unauthenticatedFired) return;
    this.unauthenticatedFired = true;
    this.opts.onUnauthenticated?.();
  }

  private async readBody(response: Response, caller: AbortSignal | undefined, own: AbortSignal, timeoutMs: number, unsafe: boolean): Promise<unknown> {
    if (response.status === 204 || response.status === 205) return undefined;
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw this.classify(error, caller, own, timeoutMs, unsafe);
    }
    if (text === '') return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      if (!response.ok) return undefined;
      throw new ApiError({ code: 'invalid_response', status: response.status, message: 'response is not JSON', mayHaveBeenApplied: unsafe });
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
