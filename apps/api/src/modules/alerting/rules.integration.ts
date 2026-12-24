// Alert rules and the digest against the real database of a slot (tables of T-310, T-339): GET/PUT /alert-rules and /digest served from
// alert_rules, alert_rule_overrides and digest_settings; canChange over the environments before and after for a member limited to some
// environments; override env_ids lower-cased (T-061 review); RLS between companies; audit rows. Stand-ins for the channel tester and
// the Telegram registrar (not used by these routes).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import type { ChannelTester } from './channel-test.ts';
import { alertingModule } from './module.ts';
import { INTERIM_RULES } from './rules.ts';
import { pendingTelegramBots } from './telegram.ts';

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers['x-test-user'];
    return Promise.resolve(typeof user === 'string' ? { kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' } : null);
  }
}
@Module({ providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class AuthModule {}

const tester: ChannelTester = { test: () => Promise.resolve({ ok: true, error: null }) };

let db: ApiDatabase;
let app: INestApplication;
let base = '';
let owner: Person;
let engineer: Person;
let limited: Person;
let viewer: Person;
let a: Company;
let b: Company;
let bOwner: Person;
/** A second live environment of company A, and an archived one. */
let env2 = '';
let archived = '';

async function call(path: string, user: Person, init: { method?: string; body?: unknown; org?: string } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'x-test-user': user.userId, 'x-dozor-org': init.org ?? a.orgId };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method: init.method ?? 'GET', headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}
const errorOf = (answer: { body: Record<string, unknown> }): Record<string, unknown> => answer.body['error'] as Record<string, unknown>;
const audits = (objectType: string, org = a): Promise<number> => db.tenant(org.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectType }, transaction }));
const rows = (sql: string, org = a): Promise<Record<string, unknown>[]> => db.tenant(org.orgId, (s) => s.query(sql));
const defaults = (extra: Record<string, unknown> = {}) => ({ ...structuredClone(INTERIM_RULES.defaults), ...extra });
const putRules = (user: Person, body: unknown, org?: string) => call('/api/v1/alert-rules', user, { method: 'PUT', body, ...(org === undefined ? {} : { org }) });

async function environment(c: Company, key: string, archive: boolean): Promise<string> {
  const id = uuidv7();
  await db.tenant(c.orgId, async ({ models, transaction }) => {
    await models.Environment.create({ orgId: c.orgId, id, name: key, key, oncallEnabled: true }, { transaction });
    if (archive) await models.Environment.update({ archivedAt: new Date() }, { where: { orgId: c.orgId, id }, transaction });
  });
  return id;
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  [engineer, limited, viewer, bOwner] = await Promise.all([createPerson(db), createPerson(db), createPerson(db), createPerson(db)]);
  a = await createCompany(db, owner);
  b = await createCompany(db, bOwner);
  env2 = await environment(a, 'staging', false);
  archived = await environment(a, 'old', true);
  await addMember(db, a, engineer, 'engineer');
  await addMember(db, a, limited, 'engineer', [a.envId]);
  await addMember(db, a, viewer, 'viewer');
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [{ name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }, { name: 'alerting', module: alertingModule({ tester, telegram: pendingTelegramBots }) }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('alert rules', () => {
  it('a company that never saved its rules reads the interim defaults; nothing is stored by a read', async () => {
    const read = await call('/api/v1/alert-rules', viewer);
    expect(read).toEqual({ status: 200, body: { defaults: INTERIM_RULES.defaults, overrides: [] } });
    expect(await rows('SELECT org_id FROM alert_rules')).toEqual([]);
    expect((await call('/api/v1/alert-rules', limited)).body).toEqual(read.body);
  });

  it('saved by an engineer: the defaults row, one override row per environment with the env_id in lower case; read back; audited', async () => {
    const body = {
      defaults: defaults({ cooldown_warning_min: 30 }),
      overrides: [
        { env_id: env2.toUpperCase(), rules: { flap_n: 3, flap_m: 5, thresholds: { node: { disk: { warning: 70, critical: 90 } } } } },
        { env_id: a.envId, rules: { min_locations: 3 } },
      ],
    };
    const saved = await putRules(engineer, body);
    expect(saved.status).toBe(200);
    const expected = {
      defaults: defaults({ cooldown_warning_min: 30 }),
      overrides: [
        { env_id: a.envId, rules: { min_locations: 3 } },
        { env_id: env2, rules: { flap_n: 3, flap_m: 5, thresholds: { node: { disk: { warning: 70, critical: 90 } } } } },
      ].sort((x, y) => (x.env_id < y.env_id ? -1 : 1)),
    };
    expect(saved.body).toEqual(expected);
    expect((await call('/api/v1/alert-rules', viewer)).body).toEqual(expected);
    const [head] = await rows('SELECT defaults FROM alert_rules');
    expect(head?.['defaults']).toEqual(defaults({ cooldown_warning_min: 30 }));
    const stored = await rows('SELECT env_id, rules FROM alert_rule_overrides ORDER BY env_id');
    expect(stored.map((r) => r['env_id'])).toEqual([a.envId, env2].sort());
    expect(await audits('alert_rules')).toBe(1);
    // another company sees and changes nothing of A (RLS), and reads its own interim rules
    expect(await rows('SELECT org_id FROM alert_rules', b)).toEqual([]);
    expect(await rows('SELECT org_id FROM alert_rule_overrides', b)).toEqual([]);
    expect((await call('/api/v1/alert-rules', bOwner, { org: b.orgId })).body).toEqual({ defaults: INTERIM_RULES.defaults, overrides: [] });
  });

  it('sent back unchanged (also with an upper-case env_id): nothing is rewritten', async () => {
    const before = await rows("SELECT xmin::text AS v FROM alert_rule_overrides ORDER BY env_id");
    const current = (await call('/api/v1/alert-rules', viewer)).body as { defaults: unknown; overrides: { env_id: string; rules: unknown }[] };
    const again = await putRules(engineer, { defaults: current.defaults, overrides: current.overrides.map((o) => ({ ...o, env_id: o.env_id.toUpperCase() })) });
    expect(again.status).toBe(200);
    expect(await rows("SELECT xmin::text AS v FROM alert_rule_overrides ORDER BY env_id")).toEqual(before);
  });

  it('an environment of another company, an unknown one or an archived one is refused for a new override; nothing is written', async () => {
    const current = (await call('/api/v1/alert-rules', viewer)).body as { defaults: unknown; overrides: unknown[] };
    for (const envId of [b.envId, randomUUID(), archived]) {
      const answer = await putRules(engineer, { defaults: current.defaults, overrides: [...current.overrides, { env_id: envId, rules: { flap_m: 4 } }] });
      expect(answer.status).toBe(400);
      expect(errorOf(answer)).toMatchObject({ code: 'validation_failed', field: 'body.overrides.2.env_id' });
    }
    expect(await rows('SELECT env_id FROM alert_rule_overrides')).toHaveLength(2);
  });

  it('a repeat of one environment that differs only by case is refused', async () => {
    const twice = await putRules(engineer, { defaults: defaults(), overrides: [{ env_id: env2, rules: {} }, { env_id: env2.toUpperCase(), rules: {} }] });
    expect(errorOf(twice)).toMatchObject({ code: 'validation_failed', field: 'body.overrides.1.env_id' });
  });

  it('roles: a viewer may not change the rules', async () => {
    expect((await putRules(viewer, { defaults: defaults(), overrides: [] })).status).toBe(403);
  });
});

describe('alert rules: a member limited to some environments (canChange over before and after)', () => {
  let c: Company;
  let own = '';
  let other = '';
  let member: Person;
  let full: Person;

  beforeAll(async () => {
    full = await createPerson(db);
    c = await createCompany(db, full);
    own = c.envId;
    other = await environment(c, 'staging', false);
    member = await createPerson(db);
    await addMember(db, c, member, 'engineer', [own]);
    const seeded = await putRules(full, { defaults: defaults(), overrides: [{ env_id: other, rules: { flap_m: 5 } }] }, c.orgId);
    expect(seeded.status).toBe(200);
  });
  const put = (overrides: unknown[], extra: Record<string, unknown> = {}) => putRules(member, { defaults: defaults(extra), overrides }, c.orgId);
  const overridesOf = async () => (await rows('SELECT env_id, rules FROM alert_rule_overrides ORDER BY env_id', c)).map((r) => [r['env_id'], r['rules']]);

  it('the defaults are a rule of every environment: refused, nothing written', async () => {
    const answer = await put([], { cooldown_critical_min: 1 });
    expect(errorOf(answer)['code']).toBe('env_scope_denied');
    expect((await rows('SELECT defaults FROM alert_rules', c))[0]?.['defaults']).toEqual(defaults());
  });

  it('adds and changes the override of their own environment (named in upper case too)', async () => {
    const added = await put([{ env_id: own.toUpperCase(), rules: { min_locations: 1 } }]);
    const visible = { defaults: defaults(), overrides: [{ env_id: own, rules: { min_locations: 1 } }] };
    expect(added.body).toEqual(visible);
    expect((await call('/api/v1/alert-rules', member, { org: c.orgId })).body).toEqual(visible);
    expect(added.status).toBe(200);
    const expected: [string, unknown][] = [[own, { min_locations: 1 }], [other, { flap_m: 5 }]];
    expect(await overridesOf()).toEqual(expected.sort((x, y) => (x[0] < y[0] ? -1 : 1)));
  });

  it('may not change or remove the override of another environment', async () => {
    const before = await overridesOf();
    expect(errorOf(await put([{ env_id: own, rules: { min_locations: 1 } }, { env_id: other, rules: { flap_m: 6 } }]))['code']).toBe('env_scope_denied');
    expect(errorOf(await put([{ env_id: other, rules: { flap_m: 5 } }]))['code']).toBe('env_scope_denied');
    expect(await overridesOf()).toEqual(before);
  });

  it('removes their own override; audited per change', async () => {
    const removed = await put([]);
    expect(removed.status).toBe(200);
    expect(await overridesOf()).toEqual([[other, { flap_m: 5 }]]);
    // the seed, the addition and the removal; a refused request writes no audit row
    expect(await audits('alert_rules', c)).toBe(3);
  });
});

describe('digest', () => {
  const digest = (extra: Record<string, unknown> = {}) => ({ enabled: true, time: '09:30', timezone: 'Europe/Berlin', sections: ['alerts', 'services'], ...extra });

  it('a digest never saved: off, 09:00 in the zone of the company, every section; nothing stored', async () => {
    const read = await call('/api/v1/digest', viewer);
    expect(read).toEqual({ status: 200, body: { enabled: false, time: '09:00', timezone: 'Europe/Berlin', sections: ['services', 'infrastructure', 'resources', 'ssl', 'alerts'] } });
    expect(await rows('SELECT org_id FROM digest_settings')).toEqual([]);
  });

  it('saved by the owner: the row, sections in the order of core, enabled_at stamped once; switched off clears it; audited', async () => {
    const saved = await call('/api/v1/digest', owner, { method: 'PUT', body: digest() });
    expect(saved).toEqual({ status: 200, body: { enabled: true, time: '09:30', timezone: 'Europe/Berlin', sections: ['services', 'alerts'] } });
    const [row] = await rows('SELECT enabled, send_time, timezone, sections, enabled_at FROM digest_settings');
    expect(row).toMatchObject({ enabled: true, send_time: '09:30', timezone: 'Europe/Berlin', sections: ['services', 'alerts'] });
    const stamped = row?.['enabled_at'];
    expect(stamped).toBeInstanceOf(Date);
    // still on with another time: the moment it was switched on stays
    await call('/api/v1/digest', owner, { method: 'PUT', body: digest({ time: '10:00' }) });
    expect((await rows('SELECT enabled_at FROM digest_settings'))[0]?.['enabled_at']).toEqual(stamped);
    expect((await call('/api/v1/digest', viewer)).body).toMatchObject({ time: '10:00' });
    const off = await call('/api/v1/digest', owner, { method: 'PUT', body: digest({ enabled: false }) });
    expect(off.status).toBe(200);
    expect((await rows('SELECT enabled, enabled_at FROM digest_settings'))[0]).toEqual({ enabled: false, enabled_at: null });
    expect(await audits('digest')).toBe(3);
    expect(await rows('SELECT org_id FROM digest_settings', b)).toEqual([]);
  });

  it('a bad time, zone or section is refused with the field; an engineer may not change it', async () => {
    expect(errorOf(await call('/api/v1/digest', owner, { method: 'PUT', body: digest({ timezone: 'Mars/Olympus' }) }))).toMatchObject({ code: 'validation_failed', field: 'body.timezone' });
    expect(errorOf(await call('/api/v1/digest', owner, { method: 'PUT', body: digest({ sections: ['alerts', 'weather'] }) }))).toMatchObject({ field: 'body.sections.1' });
    expect((await call('/api/v1/digest', engineer, { method: 'PUT', body: digest() })).status).toBe(403);
  });
});
