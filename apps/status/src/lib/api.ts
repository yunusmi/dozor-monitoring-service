// Server-side client of the public status API (@dozor/contracts/public; README of apps/api/src/modules/public). The browser never
// talks to the API: every page is rendered here and every form posts here.
//  - Reads are checked against the contract schemas; a response that does not match is an error, not a half-rendered page.
//  - Reads are cached per process for PUBLIC_CACHE_SECONDS (30 s, the contract): the API limits requests per address, and every
//    visitor of every page arrives from this server's address. Parallel misses of one path share one request; failures are not kept.
//  - Writes (subscribe, confirm, unsubscribe) are never cached and pass the visitor's address on as X-Forwarded-For (the API uses it
//    only if it trusts this server; see the T-091 report).
import { ErrorResponseTolerant, Slug } from '@dozor/contracts/common';
import { PUBLIC_CACHE_SECONDS, publicComponents, publicIncidents, publicStatus, publicSubscribe } from '@dozor/contracts/public';
import { apiBaseUrl, PUBLIC_API_PREFIX } from './config';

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
export type ApiResult<T> = { readonly ok: true; readonly data: T } | ApiFailure;

const READ_TIMEOUT_MS = 5_000;
const WRITE_TIMEOUT_MS = 10_000;
const CACHE_ENTRIES = 500;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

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

interface Parser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

async function getJson<T>(path: string, schema: Parser<T>): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl()}${path}`, {
      headers: { accept: 'application/json' },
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

async function getText(path: string, accept: string): Promise<ApiResult<{ body: string; type: string }>> {
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl()}${path}`, {
      headers: { accept },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch {
    return unreachable;
  }
  if (!response.ok) return failureOf(response);
  try {
    const body = await response.text();
    if (Buffer.byteLength(body) > MAX_TEXT_BYTES) return unreachable;
    return { ok: true, data: { body, type: response.headers.get('content-type') ?? accept } };
  } catch {
    return unreachable;
  }
}

async function postJson(path: string, body: unknown, clientAddress: string | null): Promise<ApiResult<null>> {
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' };
  if (clientAddress !== null && clientAddress !== '') headers['x-forwarded-for'] = clientAddress;
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl()}${path}`, {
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

/** A small per-process read cache: fresh hits for `ttlMs`, shared in-flight reads, failures not kept, oldest entry evicted first. */
export class ReadCache {
  readonly #entries = new Map<string, { at: number; value: unknown }>();
  readonly #pending = new Map<string, Promise<ApiResult<unknown>>>();

  constructor(
    private readonly ttlMs: number = PUBLIC_CACHE_SECONDS * 1000,
    private readonly maxEntries: number = CACHE_ENTRIES,
    private readonly now: () => number = Date.now,
  ) {}

  get<T>(key: string, load: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
    const hit = this.#entries.get(key);
    const age = hit === undefined ? Number.POSITIVE_INFINITY : this.now() - hit.at;
    if (hit !== undefined && age >= 0 && age < this.ttlMs) return Promise.resolve({ ok: true, data: hit.value as T });
    const running = this.#pending.get(key);
    if (running !== undefined) return running as Promise<ApiResult<T>>;
    const read = load().then(
      (result) => {
        this.#pending.delete(key);
        if (result.ok) {
          this.#entries.delete(key);
          if (this.#entries.size >= this.maxEntries) {
            const oldest = this.#entries.keys().next();
            if (oldest.done !== true) this.#entries.delete(oldest.value);
          }
          this.#entries.set(key, { at: this.now(), value: result.data });
        }
        return result;
      },
      () => {
        this.#pending.delete(key);
        return unreachable;
      },
    );
    this.#pending.set(key, read);
    return read;
  }

  clear(): void {
    this.#entries.clear();
    this.#pending.clear();
  }

  get size(): number {
    return this.#entries.size;
  }
}

const cache = new ReadCache();

/** Drops every cached read (tests). */
export function clearReadCache(): void {
  cache.clear();
}

export function getStatus(slug: string): Promise<ApiResult<PublicStatus>> {
  const path = pathOf(publicStatus.path, slug);
  return cache.get(path, () => getJson(path, publicStatus.response));
}

export function getComponents(slug: string): Promise<ApiResult<PublicComponent[]>> {
  const path = pathOf(publicComponents.path, slug);
  return cache.get(path, () => getJson(path, publicComponents.response));
}

export function getIncidents(slug: string): Promise<ApiResult<PublicIncident[]>> {
  const path = pathOf(publicIncidents.path, slug);
  return cache.get(path, () => getJson(path, publicIncidents.response));
}

/** The RSS feed of the API (TODO-contract in apps/api: not in @dozor/contracts/public yet). */
export function getFeed(slug: string): Promise<ApiResult<{ body: string; type: string }>> {
  const path = pathOf('/public/v1/{page}/feed.rss', slug);
  return cache.get(path, () => getText(path, 'application/rss+xml'));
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
