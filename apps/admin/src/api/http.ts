// The operator API over fetch (T-198 routes, `@dozor/contracts/admin`). Same origin: in dev vite proxies /api, in production the reverse
// proxy of the admin host routes /api/admin/* to the API (vite.config.ts). The credential is sent ONLY as `Authorization: Bearer`, never
// in the URL, a cookie or a log line; the request carries no cookie at all (`credentials: 'omit'`), so a tenant session can never ride
// along. Errors are reduced to the fixed codes of AdminApiError; the server's message text never reaches the screen.
import { isOperatorCredential } from '../auth/credential';
import {
  ADMIN_ROUTES,
  AdminApiError,
  MAX_PAGE,
  REGION_FILTERS,
  SIGNUP_FLAGS,
  type AdminApi,
  type AdminApiErrorCode,
  type AdminRequest,
  type FlagTarget,
  type PageQuery,
  type RegionFilter,
} from './types';

/** An answer larger than this is not read (the biggest real one, 500 companies with totals, is far below it). */
export const MAX_ANSWER_CHARS = 4_000_000;
export const DEFAULT_TIMEOUT_MS = 20_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface HttpAdminApiOptions {
  /** Origin and prefix before `/api/admin/v1/...`; empty for the same origin. */
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

/**
 * The HTTP status of a refused request as the panel's code. The status decides, not the body: a body may be from a proxy. The one
 * exception is 409, which the API sends for two different things (see `conflictCode`); by the status alone it is the neutral `conflict`.
 */
export function codeOfStatus(status: number): AdminApiErrorCode {
  if (status === 401) return 'unauthenticated';
  // 403 is not an answer of the operator API; for the operator it means the same as 404: this route is not there for this key.
  if (status === 404 || status === 403) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status === 400 || status === 422) return 'invalid_request';
  return 'unavailable';
}

/** A 409 body read at most this far (an error body of the API is a few hundred characters). */
const MAX_ERROR_CHARS = 16_000;

/**
 * The code of a 409 from its body, against a CLOSED list: `invalid_state` (final: a flag another operator cleared cannot be reopened)
 * or `conflict` (raced writes: may be repeated). Anything else, an unreadable body included, is the neutral `conflict`. Only `error.code`
 * is read: the server's message never reaches the screen.
 */
export function conflictCode(body: string): 'invalid_state' | 'conflict' {
  if (body.length > MAX_ERROR_CHARS) return 'conflict';
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return 'conflict';
  }
  const error: unknown = typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'error') : undefined;
  const code: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  return code === 'invalid_state' ? 'invalid_state' : 'conflict';
}

const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

/** The cancel of the caller as an Error (the reason of a signal can be any value). */
function cancelled(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new DOMException('The request was cancelled', 'AbortError');
}

function pageParams(query: PageQuery): URLSearchParams {
  const params = new URLSearchParams();
  if (query.cursor !== undefined && query.cursor !== null) {
    if (!isUuid(query.cursor)) throw new AdminApiError('invalid_request');
    params.set('cursor', query.cursor);
  }
  if (query.limit !== undefined) {
    if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > MAX_PAGE) throw new AdminApiError('invalid_request');
    params.set('limit', String(query.limit));
  }
  return params;
}

function flagPath(template: string, target: FlagTarget): string {
  // Checked before the request: a value off the contract is never put into a path.
  if (!isUuid(target.org) || !SIGNUP_FLAGS.includes(target.flag)) throw new AdminApiError('invalid_request');
  return template.replace('{org}', encodeURIComponent(target.org.toLowerCase())).replace('{flag}', encodeURIComponent(target.flag));
}

export function createHttpAdminApi(options: HttpAdminApiOptions = {}): AdminApi {
  const base = options.baseUrl ?? '';
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));

  async function call(method: 'GET' | 'PUT' | 'DELETE', path: string, request: AdminRequest, params?: URLSearchParams): Promise<unknown> {
    // A malformed key is never sent (the sign-in refuses it already; this is the second line).
    if (!isOperatorCredential(request.credential)) throw new AdminApiError('unauthenticated');
    const caller = request.signal;
    if (caller?.aborted === true) throw cancelled(caller);
    const own = new AbortController();
    let timedOut = false;
    let callerCancelled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      own.abort();
    }, timeoutMs);
    const forward = (): void => {
      callerCancelled = !timedOut;
      own.abort();
    };
    caller?.addEventListener('abort', forward, { once: true });
    const search = params === undefined ? '' : params.toString();
    const query = search === '' ? '' : `?${search}`;
    try {
      let response: Response;
      try {
        response = await doFetch(`${base}${path}${query}`, {
          method,
          headers: { Authorization: `Bearer ${request.credential}`, Accept: 'application/json' },
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: own.signal,
        });
      } catch (error) {
        // The caller's cancel stays a cancel (TanStack Query drops it); our own time limit and a network failure are "unavailable".
        if (callerCancelled && caller !== undefined) throw cancelled(caller);
        if (error instanceof AdminApiError) throw error;
        throw new AdminApiError('unavailable');
      }
      if (response.status === 409) {
        let body = '';
        try {
          body = await response.text();
        } catch {
          // An unreadable body leaves the neutral `conflict`.
          body = '';
        }
        throw new AdminApiError(conflictCode(body));
      }
      if (!response.ok) throw new AdminApiError(codeOfStatus(response.status));
      if (method === 'DELETE' || response.status === 204) return undefined;
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_ANSWER_CHARS) throw new AdminApiError('invalid_response');
      let text: string;
      try {
        text = await response.text();
      } catch {
        if (callerCancelled && caller !== undefined) throw cancelled(caller);
        throw new AdminApiError('unavailable');
      }
      if (text.length > MAX_ANSWER_CHARS) throw new AdminApiError('invalid_response');
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new AdminApiError('invalid_response');
      }
    } finally {
      clearTimeout(timer);
      caller?.removeEventListener('abort', forward);
    }
  }

  // Every method is async, so a refused input is a rejected promise like any other failure.
  return {
    limits: async (request, org) => {
      if (!isUuid(org)) throw new AdminApiError('invalid_request');
      return call('GET', ADMIN_ROUTES.limits.replace('{org}', org), request);
    },
    regions: async (request) => call('GET', ADMIN_ROUTES.regions, request),
    health: async (request) => call('GET', ADMIN_ROUTES.health, request),
    companies: async (request, query: PageQuery & { readonly region: RegionFilter }) => {
      if (!REGION_FILTERS.includes(query.region)) throw new AdminApiError('invalid_request');
      const params = pageParams(query);
      params.set('region', query.region);
      return call('GET', ADMIN_ROUTES.companies, request, params);
    },
    audit: async (request, query) => call('GET', ADMIN_ROUTES.audit, request, pageParams(query)),
    signups: async (request, query) => call('GET', ADMIN_ROUTES.signups, request, pageParams(query)),
    abuseFlags: async (request) => call('GET', ADMIN_ROUTES.abuseFlags, request),
    setFlag: async (request, target) => call('PUT', flagPath(ADMIN_ROUTES.flagSet, target), request),
    clearFlag: async (request, target) => {
      await call('DELETE', flagPath(ADMIN_ROUTES.flagClear, target), request);
    },
  };
}
