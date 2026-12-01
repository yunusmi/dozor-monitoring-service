import { csrfHeaders, type CsrfStrategy } from './csrf';
import { AbortedError, ApiError, NetworkError, TimeoutError, apiErrorFrom } from './errors';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface ApiClientOptions {
  /** `/api/v1`: same origin, so the session cookie is SameSite and there is no CORS. */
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

export interface RequestOptions<T> {
  method?: HttpMethod;
  path: string;
  query?: Readonly<Record<string, string | number | boolean | undefined>>;
  body?: unknown;
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  /** POST only; generated when absent. The caller keeps and reuses it when the user retries the same action. */
  idempotencyKey?: string;
  /** Validates the body (e.g. `Schema.parse` of the contracts). */
  parse: (raw: unknown) => T;
  /** 401 on this call is an ordinary answer (login, bootstrap), not a lost session: no global handler. */
  skipUnauthenticatedHandler?: boolean;
}

export const DEFAULT_TIMEOUT_MS = 15_000;
/** Idempotency-Key: printable ASCII, up to 255 characters (contracts primitives). */
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;

export function isValidIdempotencyKey(key: string): boolean {
  return IDEMPOTENCY_KEY.test(key);
}

export class ApiClient {
  private readonly opts: ApiClientOptions;
  private unauthenticatedFired = false;

  constructor(options: ApiClientOptions) {
    this.opts = options;
  }

  /** The session is established again (sign-in): the next 401 may fire the handler. */
  resetSession(): void {
    this.unauthenticatedFired = false;
  }

  newIdempotencyKey(): string {
    return (this.opts.newId ?? (() => crypto.randomUUID()))();
  }

  async request<T>(options: RequestOptions<T>): Promise<T> {
    const method = options.method ?? 'GET';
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
    if (method === 'POST') {
      const key = options.idempotencyKey ?? this.newIdempotencyKey();
      if (!isValidIdempotencyKey(key)) throw new RangeError('invalid Idempotency-Key');
      headers['Idempotency-Key'] = key;
    }

    const url = this.url(options.path, options.query);
    const timeout = new AbortController();
    const timer = setTimeout(() => { timeout.abort(); }, timeoutMs);
    const signal = AbortSignal.any(options.signal === undefined ? [timeout.signal] : [options.signal, timeout.signal]);

    try {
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
        throw this.classify(error, options.signal, timeout.signal, timeoutMs);
      }
      const parsed = await this.readBody(response, options.signal, timeout.signal, timeoutMs);
      if (!response.ok) {
        const err = apiErrorFrom(response.status, parsed);
        if (response.status === 401 && err.code === 'unauthenticated' && options.skipUnauthenticatedHandler !== true) {
          this.fireUnauthenticated();
        }
        throw err;
      }
      return options.parse(parsed);
    } finally {
      clearTimeout(timer);
    }
  }

  private classify(error: unknown, caller: AbortSignal | undefined, own: AbortSignal, timeoutMs: number): Error {
    if (caller?.aborted === true) return new AbortedError();
    if (own.aborted) return new TimeoutError(timeoutMs);
    return new NetworkError(error);
  }

  private fireUnauthenticated(): void {
    // Once: ten parallel queries that all get 401 must not trigger ten redirects, and a failing sign-in page must not loop.
    if (this.unauthenticatedFired) return;
    this.unauthenticatedFired = true;
    this.opts.onUnauthenticated?.();
  }

  private async readBody(response: Response, caller: AbortSignal | undefined, own: AbortSignal, timeoutMs: number): Promise<unknown> {
    if (response.status === 204 || response.status === 205) return undefined;
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw this.classify(error, caller, own, timeoutMs);
    }
    if (text === '') return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      if (!response.ok) return undefined;
      throw new ApiError({ code: 'invalid_response', status: response.status, message: 'response is not JSON' });
    }
  }

  private url(path: string, query: RequestOptions<unknown>['query']): string {
    if (!path.startsWith('/')) throw new RangeError('path must start with "/"');
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) params.set(k, String(v));
    const qs = params.toString();
    return `${this.opts.baseUrl}${path}${qs === '' ? '' : `?${qs}`}`;
  }
}
