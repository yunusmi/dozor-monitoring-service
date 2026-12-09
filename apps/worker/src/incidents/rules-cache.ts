// The alert rules of the engine, read per settle with a bounded cache (T-339). Every settle (a stored result, a round sweep) asks the
// database, in its own transaction, for the row versions (`xmin`) of the company defaults and of the override of the environment; a
// document travels and is parsed again only when its version differs from the cached one. So a committed change of the rules applies
// from the next round that is settled after it, in every worker process, and a cached entry is never used against a newer row.
//
// Bounds: at most `maxEntries` (company, environment) entries, least recently used dropped first; an entry is dropped `ttlMs` after it
// was loaded whatever the versions say (the documents are read again), so nothing of the cache outlives a short TTL even if a version
// were reused. The clock is the process's monotonic one, not the engine's processing clock.
import type { AlertRules, ParsedPart, RulesProblem } from './alert-rules.ts';
import { parseRulesPart, resolveRules } from './alert-rules.ts';

/** A stored document and its row version; `stamp` null: there is no row. `doc` is undefined when the version was the known one. */
export interface StoredRulesDoc {
  readonly stamp: string | null;
  readonly doc: unknown;
}

/** One read of IncidentStore.alertRules. */
export interface RulesRead {
  readonly defaults: StoredRulesDoc;
  readonly override: StoredRulesDoc;
}

/** The stamps the cache knows for (company, environment), passed to the read so a known document is not sent again. */
export interface KnownStamps {
  readonly defaults: string | null;
  readonly override: string | null;
}

export type ReadRules = (known: KnownStamps | null) => Promise<RulesRead>;

export interface RulesCacheOptions {
  /** Default 30 s: an entry is read again at least this often. */
  readonly ttlMs?: number;
  /** Default 10 000 (company, environment) entries. */
  readonly maxEntries?: number;
  /** Monotonic milliseconds; default performance.now. */
  readonly clock?: () => number;
}

export const RULES_CACHE_TTL_MS = 30_000;
export const RULES_CACHE_MAX_ENTRIES = 10_000;

interface Entry {
  readonly loadedAt: number;
  readonly defaultsStamp: string | null;
  readonly overrideStamp: string | null;
  readonly defaults: ParsedPart | null;
  readonly override: ParsedPart | null;
  readonly rules: AlertRules;
}

export interface RulesLookup {
  readonly rules: AlertRules;
  /** Set when a stored document was parsed again in this lookup and is unusable (the rules are then the interim ones). */
  readonly problem: RulesProblem | null;
}

export class RulesCache {
  readonly #entries = new Map<string, Entry>();
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #clock: () => number;

  constructor(options: RulesCacheOptions = {}) {
    this.#ttlMs = positiveOr(options.ttlMs, RULES_CACHE_TTL_MS);
    this.#maxEntries = Math.floor(positiveOr(options.maxEntries, RULES_CACHE_MAX_ENTRIES));
    this.#clock = options.clock ?? (() => performance.now());
  }

  get size(): number {
    return this.#entries.size;
  }

  /** The effective rules of (company, environment): the cached entry when the stored versions are the cached ones, else parsed again. */
  async lookup(orgId: string, envId: string, read: ReadRules): Promise<RulesLookup> {
    const key = `${orgId}/${envId}`;
    const now = this.#clock();
    let cached = this.#entries.get(key);
    if (cached !== undefined) {
      this.#entries.delete(key);
      if (!(now - cached.loadedAt < this.#ttlMs)) cached = undefined;
    }
    const got = await read(cached === undefined ? null : { defaults: cached.defaultsStamp, override: cached.overrideStamp });
    if (cached !== undefined && got.defaults.stamp === cached.defaultsStamp && got.override.stamp === cached.overrideStamp) {
      // Both versions are the cached ones: the entry keeps its load time (the TTL counts from the load of the documents).
      this.#entries.set(key, cached);
      return { rules: cached.rules, problem: null };
    }
    // A document whose version is the cached one is not sent again (store.ts): its parsed part is reused; any other is parsed.
    let parsed = false;
    const partOf = (doc: StoredRulesDoc, stamp: string | null | undefined, part: ParsedPart | null | undefined): ParsedPart | null => {
      if (doc.stamp === null) return null;
      if (cached !== undefined && doc.stamp === stamp && part !== undefined) return part;
      parsed = true;
      return parseRulesPart(doc.doc);
    };
    const defaults = partOf(got.defaults, cached?.defaultsStamp, cached?.defaults);
    const override = partOf(got.override, cached?.overrideStamp, cached?.override);
    const resolved = resolveRules(defaults, override);
    this.#entries.set(key, { loadedAt: now, defaultsStamp: got.defaults.stamp, overrideStamp: got.override.stamp, defaults, override, rules: resolved.rules });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next();
      if (oldest.done === true) break;
      this.#entries.delete(oldest.value);
    }
    return { rules: resolved.rules, problem: parsed ? resolved.problem : null };
  }
}

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 ? value : fallback;
}
