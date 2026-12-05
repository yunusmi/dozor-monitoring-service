// A published page as the public routes read it: found by its slug before the company is known (`lookup('public')`, the RLS policy
// lookup_public of status_pages), then its components and the feed rows in a read-only tenant scope of its company. There is no
// database role that reads only published data: the scope can read the company, so what leaves is decided here and in feed.ts (only
// the projections of the contract, every answer checked and stripped by its schema).
// Cache: one snapshot per page for PUBLIC_CACHE_SECONDS (30 s, the contract), at most CACHE_ENTRIES pages per process; the CDN in
// front gets `Cache-Control: public, max-age=30` (cors.ts). An unknown page is not cached (a flood of random slugs would evict real
// pages); the address rate limit of the foundation bounds it.
import { PUBLIC_CACHE_SECONDS } from '@dozor/contracts/public';
import type { Scope, TenantScope } from '@dozor/database/client';
import { ApiError, type ApiModels } from '../../app/index.ts';
import { type FeedPage, type FeedParams, type FeedRows, readFeedRows } from './feed.ts';
import { ids, object, str } from './rows.ts';

export interface PublicPage extends FeedPage {
  readonly orgId: string;
  readonly slug: string;
  readonly options: Readonly<Record<string, unknown>>;
}

export interface Snapshot {
  readonly page: PublicPage;
  readonly rows: FeedRows;
  /** When the rows were read (the `now` of the feed). */
  readonly at: Date;
}

/** How a snapshot reaches the database: `ctx.scopes` of a public route, or the database itself for the RSS middleware. */
export interface PageReader {
  lookup<T>(slug: string, fn: (scope: Scope<ApiModels>) => Promise<T>): Promise<T>;
  tenant<T>(orgId: string, fn: (scope: TenantScope<ApiModels>) => Promise<T>): Promise<T>;
}

export const pageNotFound = (): ApiError => new ApiError('not_found', 'no such status page');

export const CACHE_ENTRIES = 500;

/** Every cache of this process, so the editor can drop a page it changed (weak: a closed test application leaves nothing behind). */
const CACHES = new Set<WeakRef<SnapshotCache>>();

/** Drops the snapshots of these slugs in every cache of this process (the editor changed the page; other processes wait out 30 s). */
export function evictSnapshots(slugs: readonly string[]): void {
  for (const ref of CACHES) {
    const cache = ref.deref();
    if (cache === undefined) CACHES.delete(ref);
    else for (const slug of slugs) cache.evict(slug);
  }
}

export class SnapshotCache {
  readonly #entries = new Map<string, Snapshot>();
  /** Reads running now: parallel misses of one slug wait for the same read (one connection, not one per request). */
  readonly #pending = new Map<string, Promise<Snapshot>>();

  constructor(
    private readonly params: FeedParams,
    private readonly ttlMs: number = PUBLIC_CACHE_SECONDS * 1000,
    private readonly maxEntries: number = CACHE_ENTRIES,
  ) {
    CACHES.add(new WeakRef(this));
  }

  get(reader: PageReader, slug: string, now: Date): Promise<Snapshot> {
    const hit = this.#entries.get(slug);
    const age = hit === undefined ? Number.POSITIVE_INFINITY : now.getTime() - hit.at.getTime();
    // A snapshot from the future (a clock that went back) is not believed.
    if (hit !== undefined && age >= 0 && age < this.ttlMs) return Promise.resolve(hit);
    const running = this.#pending.get(slug);
    if (running !== undefined) return running;
    const read = readSnapshot(reader, slug, now, this.params).then(
      (fresh) => {
        // Kept only while this read is still the current one: an eviction (the editor changed the page) or a newer read since it
        // started means its rows may be older than what is stored or committed; the waiters get it, the cache does not.
        if (this.#pending.get(slug) !== read) return fresh;
        this.#pending.delete(slug);
        this.#entries.delete(slug);
        if (this.#entries.size >= this.maxEntries) {
          const oldest = this.#entries.keys().next();
          if (oldest.done !== true) this.#entries.delete(oldest.value);
        }
        this.#entries.set(slug, fresh);
        return fresh;
      },
      (error: unknown) => {
        // A failed read is not kept: the next request reads again.
        if (this.#pending.get(slug) === read) this.#pending.delete(slug);
        throw error;
      },
    );
    this.#pending.set(slug, read);
    return read;
  }

  evict(slug: string): void {
    this.#entries.delete(slug);
    this.#pending.delete(slug);
  }

  get size(): number {
    return this.#entries.size;
  }

  /** Reads running now (for tests). */
  get reading(): number {
    return this.#pending.size;
  }
}

export async function readSnapshot(reader: PageReader, slug: string, now: Date, params: FeedParams): Promise<Snapshot> {
  const found = await reader.lookup(slug, async (scope) => {
    const [row] = await scope.query('SELECT org_id, id FROM status_pages WHERE slug = $1', [slug]);
    return row === undefined ? null : { orgId: str(row, 'org_id'), id: str(row, 'id') };
  });
  if (found === null) throw pageNotFound();
  return reader.tenant(found.orgId, async (tenant) => {
    const [row] = await tenant.query('SELECT id, name, slug, options FROM status_pages WHERE org_id = $1 AND id = $2', [found.orgId, found.id]);
    if (row === undefined) throw pageNotFound();
    const components = await tenant.query('SELECT id, name, service_ids FROM status_components WHERE org_id = $1 AND page_id = $2 ORDER BY position', [found.orgId, found.id]);
    const page: PublicPage = {
      orgId: found.orgId,
      id: found.id,
      name: str(row, 'name'),
      slug: str(row, 'slug'),
      options: object(row, 'options'),
      components: components.map((c) => ({ id: str(c, 'id'), name: str(c, 'name'), serviceIds: ids(c, 'service_ids') })),
    };
    return { page, rows: await readFeedRows(tenant, page, now, params), at: now };
  });
}
