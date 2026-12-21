// Server-side client of the public status API (@dozor/contracts/public; README of apps/api/src/modules/public). The browser never
// talks to the API: every page is rendered here and every form posts here.
//  - Reads are checked against the contract schemas; a response that does not match is an error, not a half-rendered page.
//  - Every visitor of every page reaches the API from this server's address, so one budget of the API's address limit (1200/min,
//    16 at once; apps/api rate-limit.ts) is shared unless the API lists this server in TRUSTED_PROXIES (Q-24, README). To keep pages
//    up when that budget runs out or the API fails, reads are cached per process (ReadCache):
//      fresh answers for PUBLIC_CACHE_SECONDS (30 s, the contract), an unknown page (404) for the same time, parallel misses of one
//      path share one request, and when a refresh fails (network, 5xx, 429) the last good answer is served for up to STALE_MS,
//      marked `stale` so the page can say the data may be delayed (after a 429 the next visitor's read tries again at once).
//  - Reads and writes pass the visitor's address on as X-Forwarded-For (used by the API only from a trusted proxy). The callers give
//    `visitorAddressOf` (visitor.ts): the socket's address, or behind a proxy listed in STATUS_TRUSTED_PROXIES the nearest forwarded
//    address that is not a listed proxy, so each visitor has its own bucket of the API's address limit.
import { ErrorResponseTolerant, Slug } from '@dozor/contracts/common';
import {
  PUBLIC_CACHE_SECONDS,
  publicComponents,
  publicDomain,
  publicFeed,
  publicIncidents,
  publicStatus,
  publicSubscribe,
  publicSubscriptionConfirm,
  publicSubscriptionUnsubscribe,
} from '@dozor/contracts/public';
import { apiBaseUrl, ConfigError, PUBLIC_API_PREFIX, publicOrigin } from './config';

type Out<S> = S extends { _output: infer O } ? O : never;

export type PublicStatus = Out<typeof publicStatus.response>;
export type PublicComponent = Out<typeof publicComponents.response>[number];
export type PublicIncident = Out<typeof publicIncidents.response>[number];
export type PublicState = PublicStatus['state'];
export type SubscribeRequest = Out<typeof publicSubscribe.body>;
export type DomainAnswer = Out<typeof publicDomain.response>;
type LinkTokenBody = Out<typeof publicSubscriptionConfirm.body>;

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
  // Only the visitor's own address (visitor.ts), never a chain the visitor could have written.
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
 * answer while it is younger than `staleMs`, marked `stale`; after a network failure or a 5xx the next attempt waits another `ttlMs`,
 * after a 429 (the rate limit of one visitor's address) the next read tries again at once. Other failures are returned and not kept.
 * Oldest entry evicted first.
 */
export class ReadCache {
  readonly #entries = new Map<string, Entry>();
  /** Unknown pages: key -> when the 404 was read. */
  readonly #missing = new Map<string, number>();
  /** The last failure without a fallback (not served by `get`, which tries again): key -> when, for `peek` only. */
  readonly #failed = new Map<string, { readonly at: number; readonly result: ApiFailure }>();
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
        this.#failed.delete(key);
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
          // A 429 is the budget of the visitor whose address this read carried (T-408), not the state of the API: the attempt is not
          // counted, so the next visitor tries again with their own address. A rate-limited client cannot keep a page stale.
          const entry: Entry = { at: last.at, checked: result.status === 429 ? last.checked : at, result: last.result, stale: true };
          put(this.#entries, this.maxEntries, key, entry);
          return served<T>(entry);
        }
        put(this.#failed, this.maxMissing, key, { at, result });
        return result;
      });
    this.#pending.set(key, read);
    return read;
  }

  /**
   * What is known about `key` now, without a request: a good (or stale) answer or a 404 that `get` would serve, or a failure read
   * within the TTL (`get` does not serve failures, it tries again; `peek` lets a second reader in the same page view, such as the
   * page header, skip a second attempt at a failing API). null: nothing fresh is known (never read, expired, or a read is running).
   */
  peek<T>(key: string): ApiResult<T> | null {
    const now = this.now();
    const fresh = (at: number): boolean => now - at >= 0 && now - at < this.ttlMs;
    const missingAt = this.#missing.get(key);
    if (missingAt !== undefined && fresh(missingAt)) return notFound;
    const hit = this.#entries.get(key);
    if (hit !== undefined && fresh(hit.checked)) return served<T>(hit);
    const failed = this.#failed.get(key);
    if (failed !== undefined && fresh(failed.at)) return failed.result;
    return null;
  }

  clear(): void {
    this.#entries.clear();
    this.#missing.clear();
    this.#pending.clear();
    this.#failed.clear();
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
  domainCache.clear();
}

export function getStatus(slug: string, clientAddress: string | null): Promise<ApiResult<PublicStatus>> {
  const path = pathOf(publicStatus.path, slug);
  return cache.get(path, () => getJson(path, publicStatus.response, clientAddress));
}

/** The status answer of `slug` as far as it is known without a request (ReadCache.peek); null: not read lately. */
export function peekStatus(slug: string): ApiResult<PublicStatus> | null {
  return cache.peek<PublicStatus>(pathOf(publicStatus.path, slug));
}

export function getComponents(slug: string, clientAddress: string | null): Promise<ApiResult<PublicComponent[]>> {
  const path = pathOf(publicComponents.path, slug);
  return cache.get(path, () => getJson(path, publicComponents.response, clientAddress));
}

export function getIncidents(slug: string, clientAddress: string | null): Promise<ApiResult<PublicIncident[]>> {
  const path = pathOf(publicIncidents.path, slug);
  return cache.get(path, () => getJson(path, publicIncidents.response, clientAddress));
}

/** The RSS feed of the API (`public.feed` of the contract, application/rss+xml; read as capped text). */
export function getFeed(slug: string, clientAddress: string | null): Promise<ApiResult<{ body: string; type: string }>> {
  const path = pathOf(publicFeed.path, slug);
  return feedCache.get(path, () => getText(path, 'application/rss+xml', clientAddress));
}

export function subscribeEmail(slug: string, email: string, componentIds: readonly string[], clientAddress: string | null): Promise<ApiResult<null>> {
  const body: SubscribeRequest = { type: 'email', value: email, component_ids: [...componentIds] };
  return postJson(pathOf(publicSubscribe.path, slug), body, clientAddress);
}

/** Confirm or stop an email subscription (`public.subscription.confirm` / `.unsubscribe` of the contract, body LinkTokenBody). */
export function sendSubscriptionToken(
  slug: string,
  action: 'confirm' | 'unsubscribe',
  token: string,
  clientAddress: string | null,
): Promise<ApiResult<null>> {
  const endpoint = action === 'confirm' ? publicSubscriptionConfirm : publicSubscriptionUnsubscribe;
  const body: LinkTokenBody = { token };
  return postJson(pathOf(endpoint.path, slug), body, clientAddress);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Custom domains (T-294). A customer points its own name (CNAME, Q-67) at this server and proves it in the editor; a request whose
// Host is such a name shows that page at `/`, `/subscribe`, `/subscription` and `/feed.rss` (middleware.ts). The Host header is the
// one the visitor's browser sent (the proxy in front must pass it through unchanged); X-Forwarded-Host is never read, and the Host
// never changes `Astro.url`: links on a custom host are host-relative (`pagePath`); the one absolute address (the RSS field) is built
// from the verified name the API confirmed, never from the raw header (`pageUrl`).

/**
 * Hosts of this app itself (PROVISIONAL, Q-24/Q-67): STATUS_OWN_HOSTS, comma separated names (a port or a final dot is ignored);
 * when empty, the host of STATUS_PUBLIC_URL. A request to one of them, to an IP address, to `localhost` or without a Host keeps the
 * `/<slug>` routes. null (neither is set): custom domains are off and every host is served as before.
 */
export function ownHosts(env: Readonly<Record<string, string | undefined>> = process.env): ReadonlySet<string> | null {
  const raw = (env['STATUS_OWN_HOSTS'] ?? '').trim();
  const names = raw === '' ? [] : raw.split(',').map((item) => item.trim()).filter((item) => item !== '');
  if (names.length === 0) {
    const origin = publicOrigin(env);
    if (origin !== null) names.push(new URL(origin).host);
  }
  const hosts = new Set<string>();
  for (const name of names) {
    const host = hostName(name);
    if (host === null) console.error('[status] configuration error: STATUS_OWN_HOSTS has an entry that is not a host name; it is ignored');
    else hosts.add(host);
  }
  return hosts.size === 0 ? null : hosts;
}

/** The longest Host value worth reading: a name of 253 letters, a final dot and a port. */
const MAX_HOST_HEADER = 260;
/** The form of a stored custom domain (DomainName of @dozor/contracts/status-pages, ASCII only until Q-67). */
const DOMAIN_SHAPE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** A Host value lower-cased, without the port and the final dot; null when it is not `name[:port]` (also a bracketed IPv6 address). */
export function hostName(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw.length === 0 || raw.length > MAX_HOST_HEADER) return null;
  const match = /^([^:]+)(?::\d{1,5})?$/.exec(raw);
  const name = match?.[1]?.toLowerCase().replace(/\.$/, '') ?? '';
  return /^[a-z0-9.-]+$/.test(name) ? name : null;
}

/** `own`: the `/<slug>` routes as before. `custom`: a name that may be a customer's domain. `unknown`: never a page (404). */
export type HostRoute = { readonly kind: 'own' } | { readonly kind: 'custom'; readonly host: string } | { readonly kind: 'unknown' };

export function routeOfHost(raw: string | null, own: ReadonlySet<string> | null): HostRoute {
  if (own === null || raw === null || raw === '') return { kind: 'own' };
  // An address or `localhost` can never be a customer's domain: health checks and a local run keep working.
  if (/^\[[0-9a-f:.]+\](?::\d{1,5})?$/i.test(raw)) return { kind: 'own' };
  const host = hostName(raw);
  if (host === null) return { kind: 'unknown' };
  if (own.has(host) || host === 'localhost' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return { kind: 'own' };
  return DOMAIN_SHAPE.test(host) ? { kind: 'custom', host } : { kind: 'unknown' };
}

const CUSTOM_PATHS: Readonly<Record<string, string>> = { '/': '', '/subscribe': '/subscribe', '/subscription': '/subscription', '/feed.rss': '/feed.rss' };

/**
 * The route a path on the custom host of page `slug` is served by (`/subscribe` -> `/<slug>/subscribe`), or null (404). The page's own
 * `/<slug>/...` paths are served too, so links that still carry the slug keep working; another page's slug never is.
 */
export function customHostPath(pathname: string, slug: string): string | null {
  const path = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  // The slug-less meaning first: on the host of a page named `subscribe`, `/subscribe` is still the form.
  const direct = CUSTOM_PATHS[path];
  if (direct !== undefined) return `/${slug}${direct}`;
  if (path === `/${slug}`) return path;
  const rest = path.startsWith(`/${slug}/`) ? CUSTOM_PATHS[path.slice(slug.length + 1)] : undefined;
  return rest === undefined || rest === '' ? null : `/${slug}${rest}`;
}

/** What the middleware found for a request on a custom host (Astro.locals keeps it across a rewrite: one object per request). */
interface CustomHost {
  readonly slug: string;
  /** The verified name, normalised (lower case, no port, no final dot). */
  readonly host: string;
  /** Set once the request was rewritten to the slug route: the rewritten pass must not be routed again. */
  rewritten: boolean;
}

const CUSTOM_HOST = Symbol.for('dozor.status.custom-host');

function customHostOf(locals: object): CustomHost | null {
  const value: unknown = Reflect.get(locals, CUSTOM_HOST);
  return typeof value === 'object' && value !== null ? (value as CustomHost) : null;
}

/** Marks the request (Astro.locals) as served on the verified custom `host` of page `slug` (middleware.ts). */
export function markCustomHost(locals: object, slug: string, host: string): void {
  Reflect.set(locals, CUSTOM_HOST, { slug, host, rewritten: false } satisfies CustomHost);
}

/**
 * Marks the request as rewritten to its slug route. In Astro 7 `context.rewrite()` runs the middleware again with the same locals; the
 * second pass must go on as it is, or the page named `subscribe` would turn `/` into `/subscribe` and then into `/subscribe/subscribe`.
 */
export function markRewritten(locals: object): void {
  const custom = customHostOf(locals);
  if (custom !== null) custom.rewritten = true;
}

export function wasRewritten(locals: object): boolean {
  return customHostOf(locals)?.rewritten === true;
}

/** The scheme of a custom domain's absolute addresses (Q-67: TLS assumed). */
const CUSTOM_SCHEME = 'https:';

type PageRest = '' | '/subscribe' | '/subscription' | '/feed.rss';

/** A link to a route of page `slug`: `/<slug><rest>`, or `<rest>` (`/` for the page) on the page's own custom host. */
export function pagePath(locals: object, slug: string, rest: PageRest = ''): string {
  if (customHostOf(locals)?.slug === slug) return rest === '' ? '/' : rest;
  return `/${slug}${rest}`;
}

/**
 * An absolute address of a route of page `slug`: on its custom host the verified name over https plus `<rest>` (custom domains are assumed
 * to be served with TLS, Q-67), else `<ownOrigin>/<slug><rest>`, relative when this app's origin is not configured.
 */
export function pageUrl(locals: object, slug: string, rest: PageRest, ownOrigin: string | null): string {
  const custom = customHostOf(locals);
  if (custom?.slug === slug) return `${CUSTOM_SCHEME}//${custom.host}${rest === '' ? '/' : rest}`;
  return `${ownOrigin ?? ''}/${slug}${rest}`;
}

/**
 * Its own cache: made-up Host values can only push out other host answers, never a page. No stale answers (staleMs 0): a domain can
 * move from one company to another (unverified by one, verified by the next), so an old answer of a failing API could show one
 * company's page on another's domain. A failure without a fresh answer is a failure (the middleware answers 503).
 */
const domainCache = new ReadCache(cacheTtlMs(), CACHE_ENTRIES, Date.now, 0);

/** The page of a verified custom domain (`GET /public/v1/domains/{host}`); 404 for an unknown or unverified one. */
export function getDomainPage(host: string, clientAddress: string | null): Promise<ApiResult<DomainAnswer>> {
  const path = domainPath(host);
  // The contract's schema (public.domain, T-295): an answer that is not one slug is a failure (503), never a page.
  return domainCache.get(path, () => getJson(path, publicDomain.response, clientAddress));
}

/** `/public/v1/domains/{host}` of the contract under the configured prefix, the host encoded as one path segment. */
export function domainPath(host: string): string {
  const template = publicDomain.path;
  if (!template.startsWith('/public/v1/')) throw new Error(`unexpected public path ${template}`);
  return `${PUBLIC_API_PREFIX}${template.slice('/public/v1'.length)}`.replace('{host}', encodeURIComponent(host));
}
