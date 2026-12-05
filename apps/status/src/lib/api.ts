// Server-side client of the public status API (@dozor/contracts/public; README of apps/api/src/modules/public). The browser never
// talks to the API: every page is rendered here and every form posts here.
//  - Reads are checked against the contract schemas; a response that does not match is an error, not a half-rendered page.
//  - Every visitor of every page reaches the API from this server's address, so one budget of the API's address limit (1200/min,
//    16 at once; apps/api rate-limit.ts) is shared unless the API lists this server in TRUSTED_PROXIES (Q-24, README). To keep pages
//    up when that budget runs out or the API fails, reads are cached per process (ReadCache):
//      fresh answers for PUBLIC_CACHE_SECONDS (30 s, the contract), an unknown page (404) for the same time, parallel misses of one
//      path share one request, and when a refresh fails (network, 5xx, 429) the last good answer is served for up to STALE_MS,
//      marked `stale` so the page can say the data may be delayed.
//  - Reads and writes pass the visitor's address on as X-Forwarded-For (used by the API only from a trusted proxy).
import { ErrorResponseTolerant, Slug } from '@dozor/contracts/common';
import { PUBLIC_CACHE_SECONDS, publicComponents, publicIncidents, publicStatus, publicSubscribe } from '@dozor/contracts/public';
import { apiBaseUrl, ConfigError, PUBLIC_API_PREFIX } from './config';

type Out<S> = S extends { _output: infer O } ? O : never;

export type PublicStatus = Out<typeof publicStatus.response>;
export type PublicComponent = Out<typeof publicComponents.response>[number];
export type PublicIncident = Out<typeof publicIncidents.response>[number];
export type PublicState = PublicStatus['state'];
export type SubscribeRequest = Out<typeof publicSubscribe.body>;

/** `status` 0: the API could not be reached, timed out or answered something that is not the contract. */
export interface ApiFailure {
  readonly ok: false;
  readonly status: number;
  readonly code: string | null;
  readonly field: string | null;
}
/** `stale`: the last good answer, served because a refresh failed. */
export type ApiResult<T> = { readonly ok: true; readonly data: T; readonly stale?: boolean } | ApiFailure;

const READ_TIMEOUT_MS = 5_000;
const WRITE_TIMEOUT_MS = 10_000;
/** Cache-Control max-age of a page built from a stale or partial read (the CDN must not keep it for the full 30 s). */
export const DEGRADED_CACHE_SECONDS = 5;
/** How long the last good answer may stand in for a failing API. */
export const STALE_MS = 10 * 60_000;
const CACHE_ENTRIES = 500;
/** Feeds are larger: fewer of them (50 x 2 MB at most). */
const FEED_CACHE_ENTRIES = 50;
export const MAX_FEED_BYTES = 2 * 1024 * 1024;

/** Cached 404s (unknown page names), kept apart from the good entries. */
const MISSING_ENTRIES = 2_000;

/**
 * Test hook (DOZOR_TEST_* is the repository's test-variable prefix): a shorter cache time, so the built server can be driven past it.
 * Honoured only under vitest (VITEST is set in the test process and inherited by the server it starts), and only shortens
 * (1..30000 ms): production can never shorten the cache, the 404 time or the back-off.
 */
export function cacheTtlMs(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const normal = PUBLIC_CACHE_SECONDS * 1000;
  if ((env['VITEST'] ?? '') === '') return normal;
  const raw = env['DOZOR_TEST_READ_TTL_MS'];
  const value = raw === undefined ? Number.NaN : Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= normal ? value : normal;
}

let configLogged = false;
/** The API origin; a broken STATUS_API_URL is logged once (not silently turned into 503 pages) and rethrown. */
export function apiBase(): string {
  try {
    return apiBaseUrl();
  } catch (error) {
    if (error instanceof ConfigError && !configLogged) {
      configLogged = true;
      console.error(`[status] configuration error: ${error.message}`);
    }
    throw error;
  }
}

export function isSlug(value: string | undefined): value is string {
  return value !== undefined && Slug.safeParse(value).success;
}

/** `/public/v1/{page}/...` of the contract under the configured prefix. */
function pathOf(template: string, slug: string): string {
  if (!template.startsWith('/public/v1/')) throw new Error(`unexpected public path ${template}`);
  return `${PUBLIC_API_PREFIX}${template.slice('/public/v1'.length)}`.replace('{page}', encodeURIComponent(slug));
}

async function failureOf(response: Response): Promise<ApiFailure> {
  let code: string | null = null;
  let field: string | null = null;
  try {
    const parsed = ErrorResponseTolerant.safeParse(await response.json());
    if (parsed.success) {
      code = parsed.data.error.code;
      field = parsed.data.error.field ?? null;
    }
  } catch {
    // not JSON: the status is all we know
  }
  return { ok: false, status: response.status, code, field };
}

const unreachable: ApiFailure = { ok: false, status: 0, code: null, field: null };
const notFound: ApiFailure = { ok: false, status: 404, code: 'not_found', field: null };

function headersFor(accept: string, clientAddress: string | null): Record<string, string> {
  const headers: Record<string, string> = { accept };
  // Only the visitor's own address (not a chain the visitor could have written): Astro's clientAddress is the socket's.
  if (clientAddress !== null && clientAddress !== '') headers['x-forwarded-for'] = clientAddress;
  return headers;
}

interface Parser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

async function getJson<T>(path: string, schema: Parser<T>, clientAddress: string | null): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(`${apiBase()}${path}`, {
      headers: headersFor('application/json', clientAddress),
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch {
    return unreachable;
  }
  if (!response.ok) return failureOf(response);
  try {
    const parsed = schema.safeParse(await response.json());
    return parsed.success ? { ok: true, data: parsed.data } : unreachable;
  } catch {
    return unreachable;
  }
}

/** Reads a body up to `max` bytes, cancelling the stream as soon as it is larger (null). */
export async function readCapped(body: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function getText(path: string, accept: string, clientAddress: string | null): Promise<ApiResult<{ body: string; type: string }>> {
  let response: Response;
  try {
    response = await fetch(`${apiBase()}${path}`, {
      headers: headersFor(accept, clientAddress),
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch {
    return unreachable;
  }
  if (!response.ok) return failureOf(response);
  try {
    const body = await readCapped(response.body, MAX_FEED_BYTES);
    return body === null ? unreachable : { ok: true, data: { body, type: response.headers.get('content-type') ?? accept } };
  } catch {
    return unreachable;
  }
}

async function postJson(path: string, body: unknown, clientAddress: string | null): Promise<ApiResult<null>> {
  const headers = { ...headersFor('application/json', clientAddress), 'content-type': 'application/json' };
  let response: Response;
  try {
    response = await fetch(`${apiBase()}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch {
    return unreachable;
  }
  if (!response.ok) return failureOf(response);
  // drain the body so the connection can be reused
  await response.arrayBuffer().catch(() => undefined);
  return { ok: true, data: null };
}

/** A failure worth falling back to the last good answer: the API is down, broken or out of budget (not "no such page"). */
const transient = (result: ApiFailure): boolean => result.status === 0 || result.status === 429 || result.status >= 500;

function served<T>(entry: Entry): ApiResult<T> {
  const result = entry.result as ApiResult<T>;
  return entry.stale && result.ok ? { ...result, stale: true } : result;
}

/** `at`: when the answer was read; `checked`: the last attempt (a failed refresh keeps `at` and serves the answer as stale). */
type Entry = { readonly at: number; readonly checked: number; readonly result: ApiResult<unknown>; readonly stale: boolean };

/** Bounded insertion-ordered map: the oldest key goes first when it is full. */
function put<V>(map: Map<string, V>, max: number, key: string, value: V): void {
  map.delete(key);
  if (map.size >= max) {
    const oldest = map.keys().next();
    if (oldest.done !== true) map.delete(oldest.value);
  }
  map.set(key, value);
}

/**
 * Per-process read cache. Fresh for `ttlMs`: a good answer, and a 404 (an unknown page, so a flood of random slugs costs one API
 * request per slug and TTL). 404s live in a bounded map of their own: made-up names can only push out other 404s, never a good answer
 * or its stale fallback. Parallel misses of one key share one load. A transient failure (network, 429, 5xx) serves the last good
 * answer while it is younger than `staleMs`, marked `stale`, and waits another `ttlMs` before the next attempt; other failures are
 * returned and not kept. Oldest entry evicted first.
 */
export class ReadCache {
  readonly #entries = new Map<string, Entry>();
  /** Unknown pages: key -> when the 404 was read. */
  readonly #missing = new Map<string, number>();
  readonly #pending = new Map<string, Promise<ApiResult<unknown>>>();

  constructor(
    private readonly ttlMs: number = cacheTtlMs(),
    private readonly maxEntries: number = CACHE_ENTRIES,
    private readonly now: () => number = Date.now,
    private readonly staleMs: number = STALE_MS,
    private readonly maxMissing: number = MISSING_ENTRIES,
  ) {}

  get<T>(key: string, load: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
    const now = this.now();
    const missingAt = this.#missing.get(key);
    if (missingAt !== undefined && now - missingAt >= 0 && now - missingAt < this.ttlMs) return Promise.resolve(notFound);
    const hit = this.#entries.get(key);
    const since = hit === undefined ? Number.POSITIVE_INFINITY : now - hit.checked;
    if (hit !== undefined && since >= 0 && since < this.ttlMs) return Promise.resolve(served<T>(hit));
    const running = this.#pending.get(key);
    if (running !== undefined) return running as Promise<ApiResult<T>>;
    const read = load()
      .catch((): ApiResult<T> => unreachable)
      .then((result): ApiResult<T> => {
        this.#pending.delete(key);
        const at = this.now();
        if (result.ok) {
          this.#missing.delete(key);
          put(this.#entries, this.maxEntries, key, { at, checked: at, result, stale: false });
          return result;
        }
        if (result.status === 404) {
          // the page is gone (or never was): only its own good entry is dropped
          this.#entries.delete(key);
          put(this.#missing, this.maxMissing, key, at);
          return result;
        }
        const last = this.#entries.get(key);
        const age = last === undefined ? Number.POSITIVE_INFINITY : at - last.at;
        if (transient(result) && last !== undefined && last.result.ok && age >= 0 && age < this.staleMs) {
          const entry: Entry = { at: last.at, checked: at, result: last.result, stale: true };
          put(this.#entries, this.maxEntries, key, entry);
          return served<T>(entry);
        }
        return result;
      });
    this.#pending.set(key, read);
    return read;
  }

  clear(): void {
    this.#entries.clear();
    this.#missing.clear();
    this.#pending.clear();
  }

  /** Good or stale entries. */
  get size(): number {
    return this.#entries.size;
  }

  /** Cached 404s. */
  get missingSize(): number {
    return this.#missing.size;
  }
}

const cache = new ReadCache();
const feedCache = new ReadCache(cacheTtlMs(), FEED_CACHE_ENTRIES);

/** Drops every cached read (tests). */
export function clearReadCache(): void {
  cache.clear();
  feedCache.clear();
}

export function getStatus(slug: string, clientAddress: string | null): Promise<ApiResult<PublicStatus>> {
  const path = pathOf(publicStatus.path, slug);
  return cache.get(path, () => getJson(path, publicStatus.response, clientAddress));
}

export function getComponents(slug: string, clientAddress: string | null): Promise<ApiResult<PublicComponent[]>> {
  const path = pathOf(publicComponents.path, slug);
  return cache.get(path, () => getJson(path, publicComponents.response, clientAddress));
}

export function getIncidents(slug: string, clientAddress: string | null): Promise<ApiResult<PublicIncident[]>> {
  const path = pathOf(publicIncidents.path, slug);
  return cache.get(path, () => getJson(path, publicIncidents.response, clientAddress));
}

/** The RSS feed of the API (TODO-contract in apps/api: not in @dozor/contracts/public yet). */
export function getFeed(slug: string, clientAddress: string | null): Promise<ApiResult<{ body: string; type: string }>> {
  const path = pathOf('/public/v1/{page}/feed.rss', slug);
  return feedCache.get(path, () => getText(path, 'application/rss+xml', clientAddress));
}

export function subscribeEmail(slug: string, email: string, componentIds: readonly string[], clientAddress: string | null): Promise<ApiResult<null>> {
  const body: SubscribeRequest = { type: 'email', value: email, component_ids: [...componentIds] };
  return postJson(pathOf(publicSubscribe.path, slug), body, clientAddress);
}

/** Confirm or stop an email subscription (TODO-contract in apps/api: the paths live in its descriptors.ts, not in the contracts). */
export function sendSubscriptionToken(
  slug: string,
  action: 'confirm' | 'unsubscribe',
  token: string,
  clientAddress: string | null,
): Promise<ApiResult<null>> {
  return postJson(pathOf(`/public/v1/{page}/subscriptions/${action}`, slug), { token }, clientAddress);
}
