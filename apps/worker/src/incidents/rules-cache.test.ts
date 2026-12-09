// The cache of the alert rules (T-339): a change of a stored row (a new version) applies at the next lookup, a known version is not sent
// again, the TTL and the size bound hold, an unusable document is reported once per load and gives the interim rules.
import { describe, expect, it } from 'vitest';
import { INTERIM_ALERT_RULES } from './alert-rules.ts';
import { type KnownStamps, RULES_CACHE_MAX_ENTRIES, RULES_CACHE_TTL_MS, RulesCache, type RulesRead } from './rules-cache.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000b1';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const ENV2 = '0190a1b2-c3d4-7e5f-8a9b-0000000000e2';

/** A stand-in database: rows with a version each; a document is sent only when the known version differs (store.ts alertRules). */
class FakeRows {
  defaults: { stamp: string; doc: unknown } | null = null;
  override: { stamp: string; doc: unknown } | null = null;
  readonly asked: (KnownStamps | null)[] = [];
  #version = 100;

  setDefaults(doc: unknown): void {
    this.defaults = { stamp: String((this.#version += 1)), doc };
  }
  setOverride(doc: unknown): void {
    this.override = { stamp: String((this.#version += 1)), doc };
  }
  read = (known: KnownStamps | null): Promise<RulesRead> => {
    this.asked.push(known);
    const part = (row: { stamp: string; doc: unknown } | null, k: string | null) => ({
      stamp: row?.stamp ?? null,
      doc: row !== null && row.stamp !== k ? row.doc : undefined,
    });
    return Promise.resolve({ defaults: part(this.defaults, known?.defaults ?? null), override: part(this.override, known?.override ?? null) });
  };
}

function clock(): { now: () => number; advance: (ms: number) => void } {
  let at = 1_000;
  return { now: () => at, advance: (ms) => (at += ms) };
}

describe('RulesCache', () => {
  it('nothing stored: the interim rules', async () => {
    const rows = new FakeRows();
    const cache = new RulesCache();
    expect(await cache.lookup(ORG, ENV, rows.read)).toEqual({ rules: INTERIM_ALERT_RULES, problem: null, version: '-/-' });
    expect(rows.asked).toEqual([null]);
  });

  it('a known version is not sent again and the parsed rules are reused; a new version applies at the next lookup', async () => {
    const rows = new FakeRows();
    const cache = new RulesCache();
    rows.setDefaults({ flap_m: 5 });
    rows.setOverride({ flap_n: 3 });
    expect((await cache.lookup(ORG, ENV, rows.read)).rules).toMatchObject({ flapN: 3, flapM: 5 });
    // Same versions: the documents do not travel (undefined), the rules are those of the cache (not the interim ones).
    expect((await cache.lookup(ORG, ENV, rows.read)).rules).toMatchObject({ flapN: 3, flapM: 5 });
    expect(rows.asked[1]).toEqual({ defaults: rows.defaults?.stamp, override: rows.override?.stamp });
    // A change of the company defaults: the next lookup has it; the override (same version, not sent) is reused.
    rows.setDefaults({ flap_m: 6, cooldown_critical_min: 1 });
    expect((await cache.lookup(ORG, ENV, rows.read)).rules).toMatchObject({ flapN: 3, flapM: 6, cooldownCriticalMin: 1 });
    // The override removed: the defaults alone.
    rows.override = null;
    expect((await cache.lookup(ORG, ENV, rows.read)).rules).toMatchObject({ flapN: 2, flapM: 6 });
    // The defaults removed too: the interim rules.
    rows.defaults = null;
    expect((await cache.lookup(ORG, ENV, rows.read)).rules).toEqual(INTERIM_ALERT_RULES);
  });

  it('a change of the override alone reuses the parsed defaults', async () => {
    const rows = new FakeRows();
    const cache = new RulesCache();
    rows.setDefaults({ cooldown_warning_min: 30 });
    await cache.lookup(ORG, ENV, rows.read);
    rows.setOverride({ min_locations: 3 });
    expect((await cache.lookup(ORG, ENV, rows.read)).rules).toMatchObject({ cooldownWarningMin: 30, minLocations: 3 });
  });

  it('environments of one company are separate entries', async () => {
    const rows = new FakeRows();
    const other = new FakeRows();
    const cache = new RulesCache();
    rows.setOverride({ min_locations: 3 });
    expect((await cache.lookup(ORG, ENV, rows.read)).rules.minLocations).toBe(3);
    expect((await cache.lookup(ORG, ENV2, other.read)).rules.minLocations).toBe(2);
    expect(other.asked).toEqual([null]);
    expect(cache.size).toBe(2);
  });

  it('TTL: just before it the versions are asked; exactly at it the documents are read again (nothing known)', async () => {
    const rows = new FakeRows();
    const c = clock();
    const cache = new RulesCache({ ttlMs: 10_000, clock: c.now });
    rows.setDefaults({ flap_m: 5 });
    await cache.lookup(ORG, ENV, rows.read);
    c.advance(9_999);
    await cache.lookup(ORG, ENV, rows.read);
    expect(rows.asked[1]).not.toBeNull();
    // The TTL counts from the load, not from the last use.
    c.advance(1);
    await cache.lookup(ORG, ENV, rows.read);
    expect(rows.asked[2]).toBeNull();
    c.advance(1);
    await cache.lookup(ORG, ENV, rows.read);
    expect(rows.asked[3]).not.toBeNull();
  });

  it('bounded: the least recently used entry goes first', async () => {
    const rows = new FakeRows();
    const cache = new RulesCache({ maxEntries: 2 });
    const env = (n: number): string => `0190a1b2-c3d4-7e5f-8a9b-00000000000${String(n)}`;
    await cache.lookup(ORG, env(1), rows.read);
    await cache.lookup(ORG, env(2), rows.read);
    await cache.lookup(ORG, env(1), rows.read); // env 1 used again: env 2 is now the oldest
    await cache.lookup(ORG, env(3), rows.read);
    expect(cache.size).toBe(2);
    rows.asked.length = 0;
    await cache.lookup(ORG, env(1), rows.read);
    expect(rows.asked).toEqual([{ defaults: null, override: null }]);
    await cache.lookup(ORG, env(2), rows.read);
    expect(rows.asked[1]).toBeNull();
    expect(cache.size).toBe(2);
  });

  it('options that are not usable numbers fall back to the documented defaults', async () => {
    for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const c = clock();
      const rows = new FakeRows();
      const cache = new RulesCache({ ttlMs, maxEntries: Number.NaN, clock: c.now });
      await cache.lookup(ORG, ENV, rows.read);
      c.advance(RULES_CACHE_TTL_MS - 1);
      await cache.lookup(ORG, ENV, rows.read);
      c.advance(1);
      await cache.lookup(ORG, ENV, rows.read);
      expect([ttlMs, rows.asked[1] === null, rows.asked[2] === null]).toEqual([ttlMs, false, true]);
    }
    expect(RULES_CACHE_TTL_MS).toBe(30_000);
    expect(RULES_CACHE_MAX_ENTRIES).toBe(10_000);
  });

  it('an unusable document: the interim rules, the problem reported when it is parsed, not again while it is cached', async () => {
    const rows = new FakeRows();
    const cache = new RulesCache();
    rows.setDefaults({ flap_m: 5 });
    rows.setOverride({ flap_n: 'three' });
    expect(await cache.lookup(ORG, ENV, rows.read)).toMatchObject({ rules: INTERIM_ALERT_RULES, problem: { part: 'override', field: 'flap_n' } });
    expect(await cache.lookup(ORG, ENV, rows.read)).toMatchObject({ rules: INTERIM_ALERT_RULES, problem: null });
    // Fixed: applies at the next lookup.
    rows.setOverride({ flap_n: 3 });
    expect(await cache.lookup(ORG, ENV, rows.read)).toMatchObject({ rules: { ...INTERIM_ALERT_RULES, flapN: 3, flapM: 5 }, problem: null });
    // A stored document that is not an object.
    rows.setDefaults([1, 2]);
    expect((await cache.lookup(ORG, ENV, rows.read)).problem).toEqual({ part: 'defaults', field: '(document)' });
  });

  it('version: the same while the rows stay, a new one when a row changes, comes or goes (re-arms the warnings, review M3)', async () => {
    const rows = new FakeRows();
    const cache = new RulesCache();
    const v0 = (await cache.lookup(ORG, ENV, rows.read)).version;
    rows.setDefaults({ flap_m: 5 });
    const v1 = (await cache.lookup(ORG, ENV, rows.read)).version;
    expect((await cache.lookup(ORG, ENV, rows.read)).version).toBe(v1);
    rows.setOverride({ flap_n: 3 });
    const v2 = (await cache.lookup(ORG, ENV, rows.read)).version;
    rows.override = null;
    const v3 = (await cache.lookup(ORG, ENV, rows.read)).version;
    expect(new Set([v0, v1, v2])).toHaveProperty('size', 3);
    expect(v3).toBe(v1);
  });

  it('begin and finish around a statement of the caller: begin gives the stamps to send, finish takes what came back', async () => {
    const rows = new FakeRows();
    const cache = new RulesCache();
    rows.setDefaults({ min_locations: 3 });
    const first = cache.begin(ORG, ENV);
    expect(first.known).toBeNull();
    expect(cache.finish(first, await rows.read(first.known)).rules.minLocations).toBe(3);
    const second = cache.begin(ORG, ENV);
    expect(second.known).toEqual({ defaults: rows.defaults?.stamp, override: null });
    const got = await rows.read(second.known);
    expect(got.defaults.doc).toBeUndefined();
    expect(cache.finish(second, got).rules.minLocations).toBe(3);
  });

  it('a version the cache knows but whose document never arrived is not trusted (fail closed)', async () => {
    const cache = new RulesCache();
    const read = (): Promise<RulesRead> => Promise.resolve({ defaults: { stamp: '7', doc: undefined }, override: { stamp: null, doc: undefined } });
    expect(await cache.lookup(ORG, ENV, read)).toMatchObject({ rules: INTERIM_ALERT_RULES, problem: { part: 'defaults', field: '(document)' } });
  });

  it('a failed read leaves nothing behind and is thrown to the caller (the transaction is retried)', async () => {
    const rows = new FakeRows();
    const cache = new RulesCache();
    rows.setDefaults({ flap_m: 5 });
    await cache.lookup(ORG, ENV, rows.read);
    await expect(cache.lookup(ORG, ENV, () => Promise.reject(new Error('connection lost')))).rejects.toThrow('connection lost');
    expect((await cache.lookup(ORG, ENV, rows.read)).rules.flapM).toBe(5);
  });
});
