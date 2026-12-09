// The alert rules of the engine with a bounded cache (T-339). Every settle (a stored result, a round sweep) sends the row versions
// (`xmin`) the cache knows for the company defaults and the override of the environment WITH its settle statement (store.ts settleLoad,
// in the transaction of the result writer or of the sweep, no round trip of its own); a document comes back and is parsed again only
// when its version differs from the cached one. So a committed change of the rules applies from the next round settled after it, in
// every worker process, and a cached entry is never used against a newer row.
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

/** What the settle statement read of the rules. */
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
  /** The row versions the rules come from: a new value whenever a stored document changed (or a row came or went). */
  readonly version: string;
}

/** One lookup between RulesCache.begin and RulesCache.finish: the stamps to send with the read. */
export interface RulesTicket {
  readonly key: string;
  readonly now: number;
  readonly entry: Entry | undefined;
  readonly known: KnownStamps | null;
}

const versionOf = (defaults: string | null, override: string | null): string => `${defaults ?? '-'}/${override ?? '-'}`;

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

  /** begin, the read, finish. */
  async lookup(orgId: string, envId: string, read: ReadRules): Promise<RulesLookup> {
    const ticket = this.begin(orgId, envId);
    return this.finish(ticket, await read(ticket.known));
  }

  /** The stamps to send with the read of (company, environment); an entry past its TTL is dropped (nothing is known). */
  begin(orgId: string, envId: string): RulesTicket {
    const key = `${orgId}/${envId}`;
    const now = this.#clock();
    let entry = this.#entries.get(key);
    if (entry !== undefined && !(now - entry.loadedAt < this.#ttlMs)) {
      this.#entries.delete(key);
      entry = undefined;
    }
    return { key, now, entry, known: entry === undefined ? null : { defaults: entry.defaultsStamp, override: entry.overrideStamp } };
  }

  /** The effective rules from what the read returned for `ticket`: the cached entry when the versions are the cached ones. */
  finish(ticket: RulesTicket, got: RulesRead): RulesLookup {
    const cached = ticket.entry;
    const version = versionOf(got.defaults.stamp, got.override.stamp);
    // Least recently used first: an entry used now goes to the end of the map.
    this.#entries.delete(ticket.key);
    if (cached !== undefined && got.defaults.stamp === cached.defaultsStamp && got.override.stamp === cached.overrideStamp) {
      // Both versions are the cached ones: the entry keeps its load time (the TTL counts from the load of the documents).
      this.#entries.set(ticket.key, cached);
      return { rules: cached.rules, problem: null, version };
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
    this.#entries.set(ticket.key, {
      loadedAt: ticket.now,
      defaultsStamp: got.defaults.stamp,
      overrideStamp: got.override.stamp,
      defaults,
      override,
      rules: resolved.rules,
    });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next();
      if (oldest.done === true) break;
      this.#entries.delete(oldest.value);
    }
    return { rules: resolved.rules, problem: parsed ? resolved.problem : null, version };
  }
}

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 ? value : fallback;
}
