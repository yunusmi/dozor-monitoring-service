// HTTP tests of the alert rules and the digest with in-memory stores (their tables are not migrated yet, settings-store.ts): threshold
// validation, per-environment overrides, canChange over the environments before and after (T-144), the digest settings.
import { Module, type INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { call, errorCode, fakeDatabase, startApi, type TestMember } from '../slo/test-support.ts';
import { RulesController } from './rules.controller.ts';
import { INTERIM_RULES } from './rules.ts';
import type { SettingsStore, StoredDigest } from './settings-store.ts';
import type { AlertingStore } from './store.ts';
import { ALERTING_STORE, SETTINGS_STORE } from './tokens.ts';

const id = (n: number): string => `0190a5b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const OWNER = id(1);
const ENGINEER = id(2);
const LIMITED = id(3);
const VIEWER = id(4);
const SCOPED_VIEWER = id(5);
const ARCHIVED_VIEWER = id(6);
const ENV1 = id(11);
const ENV2 = id(12);
const ARCHIVED = id(13);
const NOW = Date.UTC(2030, 0, 7, 10, 0);

const members: Record<string, TestMember> = {
  [OWNER]: { role: 'owner', envScope: null },
  [ENGINEER]: { role: 'engineer', envScope: null },
  [LIMITED]: { role: 'engineer', envScope: [ENV1] },
  [SCOPED_VIEWER]: { role: 'viewer', envScope: [ENV1, ARCHIVED] },
  [ARCHIVED_VIEWER]: { role: 'viewer', envScope: [ARCHIVED] },
  [VIEWER]: { role: 'viewer', envScope: null },
};

const scene: { defaults: unknown; overrides: Map<string, unknown>; digest: StoredDigest | null; writes: number } = { defaults: null, overrides: new Map(), digest: null, writes: 0 };

const settings: SettingsStore = {
  environments: () => Promise.resolve([{ id: ENV1, archived: false }, { id: ENV2, archived: false }, { id: ARCHIVED, archived: true }]),
  companyTimeZone: () => Promise.resolve('Europe/Moscow'),
  readRules: () => Promise.resolve({ defaults: scene.defaults, overrides: [...scene.overrides].map(([envId, rules]) => ({ envId, rules })) }),
  writeRules: (_t, defaults, upserts, deletes) => {
    scene.writes += 1;
    scene.defaults = defaults;
    for (const envId of deletes) scene.overrides.delete(envId);
    for (const o of upserts) scene.overrides.set(o.envId, o.rules);
    return Promise.resolve();
  },
  readDigest: () => Promise.resolve(scene.digest),
  writeDigest: (_t, d) => {
    scene.writes += 1;
    scene.digest = d;
    return Promise.resolve();
  },
};

/** Only the company lock is used by these routes. */
const store = { lockCompany: () => Promise.resolve() } as unknown as AlertingStore;

const defaults = (extra: Record<string, unknown> = {}) => ({ ...structuredClone(INTERIM_RULES.defaults), ...extra });
const withThreshold = (kind: string, metric: string, warning: number | null, critical: number | null) => defaults({ thresholds: { [kind]: { [metric]: { warning, critical } } } });
const put = (user: string, body: unknown) => call(base, '/api/v1/alert-rules', { method: 'PUT', user, body });
const fieldOf = (answer: { body: Record<string, unknown> }): unknown => (answer.body['error'] as Record<string, unknown> | undefined)?.['field'];

let app: INestApplication;
let base = '';
const audits: unknown[] = [];

beforeAll(async () => {
  @Module({ controllers: [RulesController], providers: [{ provide: SETTINGS_STORE, useValue: settings }, { provide: ALERTING_STORE, useValue: store }] })
  class TestRulesModule {}
  ({ app, base } = await startApi(TestRulesModule, 'alerting', fakeDatabase(members, audits, [ENV1, ENV2]), () => new Date(NOW)));
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  scene.defaults = null;
  scene.overrides = new Map();
  scene.digest = null;
  scene.writes = 0;
  audits.length = 0;
});

describe('alert rules: reading', () => {
  it('a company that never saved its rules reads the interim defaults including for a member with a live environment', async () => {
    const read = await call(base, '/api/v1/alert-rules', { user: VIEWER });
    expect(read.status).toBe(200);
    expect(read.body).toEqual({ defaults: INTERIM_RULES.defaults, overrides: [] });
    expect((await call(base, '/api/v1/alert-rules', { user: LIMITED })).body).toEqual(read.body);
  });

  it('only visible live overrides, no company digest or edit rights for a limited viewer', async () => {
    for (const id of [ENV1, ENV2, ARCHIVED]) scene.overrides.set(id, { flap_m: 5 });
    const read = await call(base, '/api/v1/alert-rules', { user: SCOPED_VIEWER });
    expect(read.status).toBe(200);
    expect(read.body).toEqual({ defaults: INTERIM_RULES.defaults, overrides: [{ env_id: ENV1, rules: { flap_m: 5 } }] });
    expect((await put(SCOPED_VIEWER, read.body)).status).toBe(403);
    expect((await call(base, '/api/v1/alert-rules', { user: ARCHIVED_VIEWER })).status).toBe(403);
    expect((await call(base, '/api/v1/digest', { user: SCOPED_VIEWER })).status).toBe(403);
  });
});

describe('alert rules: threshold validation', () => {
  it('levels in range and the critical one stricter (above, below for ssl_days); the field names the level', async () => {
    const over = await put(ENGINEER, { defaults: withThreshold('node', 'disk', 101, null), overrides: [] });
    expect(fieldOf(over)).toBe('body.defaults.thresholds.node.disk.warning');
    const loose = await put(ENGINEER, { defaults: withThreshold('node', 'disk', 90, 80), overrides: [] });
    expect(fieldOf(loose)).toBe('body.defaults.thresholds.node.disk.critical');
    const sslWrong = await put(ENGINEER, { defaults: withThreshold('ssl', 'ssl_days', 3, 14), overrides: [] });
    expect(fieldOf(sslWrong)).toBe('body.defaults.thresholds.ssl.ssl_days.critical');
    expect((await put(ENGINEER, { defaults: withThreshold('ssl', 'ssl_days', 14, 3), overrides: [] })).status).toBe(200);
    expect((await put(ENGINEER, { defaults: withThreshold('http', 'p95', 2000, 5000), overrides: [] })).status).toBe(200);
  });

  it('a critical level is optional (Q-08 interim); a warning is not; an unknown metric or a metric of another kind is refused', async () => {
    expect((await put(ENGINEER, { defaults: withThreshold('node', 'cpu', 90, null), overrides: [] })).status).toBe(200);
    expect(fieldOf(await put(ENGINEER, { defaults: withThreshold('node', 'disk', null, 95), overrides: [] }))).toBe('body.defaults.thresholds.node.disk.warning');
    expect(fieldOf(await put(ENGINEER, { defaults: withThreshold('node', 'temperature', 1, 2), overrides: [] }))).toBe('body.defaults.thresholds.node.temperature');
    expect(fieldOf(await put(ENGINEER, { defaults: withThreshold('http', 'disk', 80, 90), overrides: [] }))).toBe('body.defaults.thresholds.http.disk');
  });

  it('a pair stored as it is passes unchanged (a stored warning null stays valid until it is edited)', async () => {
    scene.defaults = withThreshold('node', 'disk', null, 95);
    expect((await put(ENGINEER, { defaults: withThreshold('node', 'disk', null, 95), overrides: [] })).status).toBe(200);
    expect(fieldOf(await put(ENGINEER, { defaults: withThreshold('node', 'disk', null, 96), overrides: [] }))).toBe('body.defaults.thresholds.node.disk.warning');
  });

  it('the contract refuses flap_n over flap_m and values out of its range before the handler', async () => {
    expect((await put(ENGINEER, { defaults: defaults({ flap_n: 4, flap_m: 3 }), overrides: [] })).status).toBe(400);
    expect((await put(ENGINEER, { defaults: defaults({ min_locations: 0 }), overrides: [] })).status).toBe(400);
  });
});

describe('alert rules: per-environment overrides', () => {
  it('stored per environment and answered by env id; the effective flapping window of the environment is checked', async () => {
    const ok = await put(ENGINEER, { defaults: defaults(), overrides: [{ env_id: ENV2, rules: { flap_m: 5 } }, { env_id: ENV1, rules: { thresholds: { node: { disk: { warning: 70, critical: 90 } } } } }] });
    expect(ok.status).toBe(200);
    expect((ok.body['overrides'] as { env_id: string }[]).map((o) => o.env_id)).toEqual([ENV1, ENV2]);
    expect([...scene.overrides.keys()].sort()).toEqual([ENV1, ENV2]);
    // defaults flap_m 3 with an override flap_n 4: 4 of 3 in that environment
    const window = await put(ENGINEER, { defaults: defaults(), overrides: [{ env_id: ENV1, rules: { flap_n: 4 } }] });
    expect(fieldOf(window)).toBe('body.overrides.0.rules.flap_n');
    const thresholds = await put(ENGINEER, { defaults: defaults(), overrides: [{ env_id: ENV1, rules: { thresholds: { node: { disk: { warning: 95, critical: 90 } } } } }] });
    expect(fieldOf(thresholds)).toBe('body.overrides.0.rules.thresholds.node.disk.critical');
  });

  it('an environment that is not the company\'s, or is archived, is refused for a new override; one override per environment (contract)', async () => {
    expect(fieldOf(await put(ENGINEER, { defaults: defaults(), overrides: [{ env_id: id(99), rules: { flap_m: 5 } }] }))).toBe('body.overrides.0.env_id');
    expect(fieldOf(await put(ENGINEER, { defaults: defaults(), overrides: [{ env_id: ARCHIVED, rules: { flap_m: 5 } }] }))).toBe('body.overrides.0.env_id');
    expect((await put(ENGINEER, { defaults: defaults(), overrides: [{ env_id: ENV1, rules: {} }, { env_id: ENV1, rules: {} }] })).status).toBe(400);
  });

  it('an env_id in upper case is the same environment: stored and answered in lower case; a repeat differing by case is refused', async () => {
    const upper = await put(ENGINEER, { defaults: defaults(), overrides: [{ env_id: ENV1.toUpperCase(), rules: { flap_m: 5 } }] });
    expect(upper.status).toBe(200);
    expect(upper.body['overrides']).toEqual([{ env_id: ENV1, rules: { flap_m: 5 } }]);
    expect([...scene.overrides.keys()]).toEqual([ENV1]);
    // sent back in upper case unchanged: nothing changes, nothing is written
    const writes = scene.writes;
    expect((await put(ENGINEER, { defaults: defaults(), overrides: [{ env_id: ENV1.toUpperCase(), rules: { flap_m: 5 } }] })).status).toBe(200);
    expect(scene.writes).toBe(writes);
    const twice = await put(ENGINEER, { defaults: defaults(), overrides: [{ env_id: ENV1, rules: {} }, { env_id: ENV1.toUpperCase(), rules: {} }] });
    expect(twice.status).toBe(400);
    expect(fieldOf(twice)).toBe('body.overrides.1.env_id');
  });

  it('a limited member names their own environment in upper case: it is theirs (the scope compares lower case ids)', async () => {
    scene.defaults = defaults();
    const own = await put(LIMITED, { defaults: defaults(), overrides: [{ env_id: ENV1.toUpperCase(), rules: { flap_m: 6 } }] });
    expect(own.status).toBe(200);
    expect([...scene.overrides.keys()]).toEqual([ENV1]);
    const other = await put(LIMITED, { defaults: defaults(), overrides: [{ env_id: ENV1, rules: { flap_m: 6 } }, { env_id: ENV2.toUpperCase(), rules: { flap_m: 6 } }] });
    expect(errorCode(other)).toBe('env_scope_denied');
  });

  it('an unchanged override of an archived environment is sent back as read and passes', async () => {
    scene.defaults = defaults();
    scene.overrides.set(ARCHIVED, { flap_m: 5 });
    expect((await put(ENGINEER, { defaults: defaults(), overrides: [{ env_id: ARCHIVED, rules: { flap_m: 5 } }] })).status).toBe(200);
  });
});

describe('alert rules: who may change what (rules.manage, environments reach, T-144)', () => {
  it('a viewer may not; an engineer of every environment may change everything; audited', async () => {
    expect((await put(VIEWER, { defaults: defaults(), overrides: [] })).status).toBe(403);
    expect((await put(ENGINEER, { defaults: defaults({ cooldown_warning_min: 30 }), overrides: [] })).status).toBe(200);
    expect(audits).toHaveLength(1);
  });

  it('a limited member: the defaults are a rule of every environment ("all"): refused', async () => {
    scene.defaults = defaults();
    const answer = await put(LIMITED, { defaults: defaults({ cooldown_warning_min: 30 }), overrides: [] });
    expect(errorCode(answer)).toBe('env_scope_denied');
    expect(scene.writes).toBe(0);
  });

  it('a limited member changes, adds and removes the override of their own environment only (union of before and after)', async () => {
    scene.defaults = defaults();
    scene.overrides.set(ENV2, { flap_m: 5 });
    const own = await put(LIMITED, { defaults: defaults(), overrides: [{ env_id: ENV1, rules: { flap_m: 6 } }] });
    expect(own.body).toEqual({ defaults: defaults(), overrides: [{ env_id: ENV1, rules: { flap_m: 6 } }] });
    expect(own.status).toBe(200);
    const changeOther = await put(LIMITED, { defaults: defaults(), overrides: [{ env_id: ENV1, rules: { flap_m: 6 } }, { env_id: ENV2, rules: { flap_m: 7 } }] });
    expect(errorCode(changeOther)).toBe('env_scope_denied');
    const removeOther = await put(LIMITED, { defaults: defaults(), overrides: [{ env_id: ENV2, rules: { flap_m: 5 } }] });
    expect(errorCode(removeOther)).toBe('env_scope_denied');
    const removeOwn = await put(LIMITED, { defaults: defaults(), overrides: [] });
    expect(removeOwn.status).toBe(200);
    expect([...scene.overrides.keys()]).toEqual([ENV2]);
  });

  it('a limited member sending the document back unchanged changes nothing and passes', async () => {
    scene.defaults = defaults();
    scene.overrides.set(ENV2, { flap_m: 5 });
    expect((await put(LIMITED, { defaults: defaults(), overrides: [] })).status).toBe(200);
    expect(scene.writes).toBe(0);
  });
});

describe('digest', () => {
  const digest = (extra: Record<string, unknown> = {}) => ({ enabled: true, time: '09:30', timezone: 'Europe/Berlin', sections: ['alerts', 'services'], ...extra });

  it('a digest never saved: off, 09:00 in the zone of the company, every section', async () => {
    const read = await call(base, '/api/v1/digest', { user: VIEWER });
    expect(read.body).toEqual({ enabled: false, time: '09:00', timezone: 'Europe/Moscow', sections: ['services', 'infrastructure', 'resources', 'ssl', 'alerts'] });
  });

  it('saved with the sections in the order of core; an unknown section is refused; switching on stamps the moment', async () => {
    const saved = await call(base, '/api/v1/digest', { method: 'PUT', user: OWNER, body: digest() });
    expect(saved.status).toBe(200);
    expect(saved.body['sections']).toEqual(['services', 'alerts']);
    expect(scene.digest?.enabledAt?.getTime()).toBe(NOW);
    const unknown = await call(base, '/api/v1/digest', { method: 'PUT', user: OWNER, body: digest({ sections: ['alerts', 'weather'] }) });
    expect(fieldOf(unknown)).toBe('body.sections.1');
    const off = await call(base, '/api/v1/digest', { method: 'PUT', user: OWNER, body: digest({ enabled: false }) });
    expect(off.status).toBe(200);
    expect(scene.digest?.enabledAt).toBeNull();
  });

  it('roles: an engineer may not change it (org.settings, admin)', async () => {
    expect((await call(base, '/api/v1/digest', { method: 'PUT', user: ENGINEER, body: digest() })).status).toBe(403);
  });
});
