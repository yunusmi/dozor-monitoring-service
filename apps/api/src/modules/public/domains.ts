// A page found by its custom domain (T-294): the status app (apps/status) asks which page a request's Host shows. Only a domain with
// `domain_verified_at` set answers; an unknown, unverified or malformed name is the same 404 as an unknown page, so the answer tells
// nobody whether a company claimed a name it has not proven. The row is found through the RLS policy `lookup_public` of
// status_pages (`custom_domain = app.lookup_public AND domain_verified_at IS NOT NULL`, migration 0002-05); no tenant scope is opened.
// Cache: one answer per host for PUBLIC_CACHE_SECONDS (30 s) per process, like the page snapshots (pages.ts). An unknown host is not
// cached (a flood of made-up names would evict real ones); the foundation's address rate limit bounds it. The status editor drops the
// old and new name of a page it changed, verified or unverified from every cache of its process after the COMMIT (`evictDomains`,
// T-309), so the next look-up of that process reads again. Other API processes, and a release by the worker's re-verification sweep
// (T-277, another process), are not told: there a changed or unverified domain keeps answering for up to PUBLIC_CACHE_SECONDS (30 s);
// the status server's read cache and a CDN in front keep their own copies (see status/README.md).
import { PUBLIC_CACHE_SECONDS } from '@dozor/contracts/public';
import type { Scope } from '@dozor/database/client';
import type { ApiModels } from '../../app/index.ts';
import { DOMAIN_RULES, MAX_DOMAIN_LENGTH, parseDomain } from '../domains/name.ts';
import { CACHE_ENTRIES, pageNotFound } from './pages.ts';
import { str } from './rows.ts';

/** The longest Host value worth reading: a name of 253 letters, a final dot and a port. */
export const MAX_HOST_INPUT = MAX_DOMAIN_LENGTH + 1 + 6;

/**
 * The name of a Host as stored in `status_pages.custom_domain`, or null when it can never be one: lower case, without the port and the
 * final dot, then the name rules of the domains module (no IP address, no single label, no special-use name, no unicode until Q-67).
 */
export function normaliseHost(input: string): string | null {
  if (input.length === 0 || input.length > MAX_HOST_INPUT) return null;
  // A port: `name:8443`. A second colon (an IPv6 address, bracketed or not) is left for the name rules to refuse.
  const port = /^([^:]*):\d{1,5}$/.exec(input);
  const name = port === null ? input : (port[1] ?? '');
  const parsed = parseDomain(name.toLowerCase(), DOMAIN_RULES);
  return parsed.ok ? parsed.domain : null;
}

/** How the look-up reaches the database: `ctx.scopes.lookup('public', ...)` of a public route. */
export type DomainReader = <T>(host: string, fn: (scope: Scope<ApiModels>) => Promise<T>) => Promise<T>;

/** Every domain cache of this process, so the editor can drop a name it changed (weak: a closed test application leaves nothing behind). */
const CACHES = new Set<WeakRef<DomainCache>>();

/** Drops these normalised hosts (null: no domain, skipped) from every domain cache of this process; other processes wait out 30 s. */
export function evictDomains(hosts: readonly (string | null)[]): void {
  for (const ref of CACHES) {
    const cache = ref.deref();
    if (cache === undefined) CACHES.delete(ref);
    else for (const host of hosts) if (host !== null) cache.evict(host);
  }
}

interface Hit {
  readonly slug: string;
  readonly at: number;
}

export class DomainCache {
  readonly #entries = new Map<string, Hit>();
  /** Parallel misses of one host wait for the same read. */
  readonly #pending = new Map<string, Promise<string>>();

  constructor(
    private readonly ttlMs: number = PUBLIC_CACHE_SECONDS * 1000,
    private readonly maxEntries: number = CACHE_ENTRIES,
  ) {
    CACHES.add(new WeakRef(this));
  }

  /** The slug of the page of a normalised host; 404 `not_found` when no page has proven it. */
  get(reader: DomainReader, host: string, now: Date): Promise<string> {
    const hit = this.#entries.get(host);
    const age = hit === undefined ? Number.POSITIVE_INFINITY : now.getTime() - hit.at;
    // An answer from the future (a clock that went back) is not believed.
    if (hit !== undefined && age >= 0 && age < this.ttlMs) return Promise.resolve(hit.slug);
    const running = this.#pending.get(host);
    if (running !== undefined) return running;
    const read: Promise<string> = readDomain(reader, host).then(
      (slug) => {
        // Kept only while this read is still the current one (an eviction since it started): the waiters get it, the cache does not.
        const current = this.#pending.get(host) === read;
        if (current) {
          this.#pending.delete(host);
          this.#entries.delete(host);
        }
        if (slug === null) throw pageNotFound();
        if (current) {
          if (this.#entries.size >= this.maxEntries) {
            const oldest = this.#entries.keys().next();
            if (oldest.done !== true) this.#entries.delete(oldest.value);
          }
          this.#entries.set(host, { slug, at: now.getTime() });
        }
        return slug;
      },
      (error: unknown) => {
        // A failed read is not kept: the next request reads again.
        if (this.#pending.get(host) === read) this.#pending.delete(host);
        throw error;
      },
    );
    this.#pending.set(host, read);
    return read;
  }

  evict(host: string): void {
    this.#entries.delete(host);
    this.#pending.delete(host);
  }

  get size(): number {
    return this.#entries.size;
  }

  /** Reads running now (for tests). */
  get reading(): number {
    return this.#pending.size;
  }
}

async function readDomain(reader: DomainReader, host: string): Promise<string | null> {
  return reader(host, async (scope) => {
    // The policy already hides unverified rows; the condition is repeated so the query alone states what it answers.
    const [row] = await scope.query('SELECT slug FROM status_pages WHERE custom_domain = $1 AND domain_verified_at IS NOT NULL', [host]);
    return row === undefined ? null : str(row, 'slug');
  });
}
