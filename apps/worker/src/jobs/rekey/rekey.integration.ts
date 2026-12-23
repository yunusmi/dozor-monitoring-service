// The rekey job against the database of the slot (DOZOR_IT_SLOT, e.g. t436a): the real statements under the real roles, grants and
// policies (dozor_system lists the companies, dozor_app reads and writes in the scope of the company and of the account), the
// compare-and-set, the audit rows, and that the invite outbox rows are only counted. Keys are random per run: rows that earlier runs
// left in the slot are unreadable for this one and are only counted.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { decrypt, encrypt, envelopeKeyId } from '@dozor/crypto/envelope';
import { type Keyring, parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany, type System, systemDatabase } from '../../integration/support.ts';
import { silentLogger } from '../../logger.ts';
import { AUDIT_ACTION, AUDIT_SOURCE, Rekey, type RekeyReport, rekeyStore, SECRET_VALUE_WRITE_SQL } from './rekey.ts';
import { verdictOf } from './report.ts';

const K0 = randomBytes(32).toString('base64');
const K1 = randomBytes(32).toString('base64');
const K2 = randomBytes(32).toString('base64');
const before = parseKeyring(`k1:active:${K1}`);
const switched = parseKeyring(`k2:active:${K2},k1:decrypt:${K1}`);
const only2 = parseKeyring(`k2:active:${K2}`);
const foreign = parseKeyring(`k0:active:${K0}`);
const MAC = (keyId: string): string => `v1.${keyId}.${randomBytes(32).toString('base64url')}`;

let app: App;
let system: System;

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});

afterAll(async () => {
  await app.close();
  await system.close();
});

interface Fixture {
  readonly c: Company;
  readonly secretId: string;
  /** Value id -> plaintext. */
  readonly values: Map<string, { readonly envId: string | null; readonly plain: string }>;
  readonly checkId: string;
  readonly userId: string;
  readonly outboxId: string;
}

/** A company with two secret values and a heartbeat token under `ring`, a member with TOTP, backup and email codes, a pending invite letter. */
async function fixture(ring: Keyring): Promise<Fixture> {
  const c = await createCompany(app, 0);
  const secretId = uuidv7();
  const values = new Map([
    [uuidv7(), { envId: null, plain: `common ${randomUUID()}` }],
    [uuidv7(), { envId: c.envId, plain: `production ${randomUUID()}` }],
  ]);
  const checkId = uuidv7();
  const userId = uuidv7();
  const token = randomBytes(24).toString('base64url');
  const inviteId = uuidv7();
  const outboxId = await app.tenant(c.orgId, { userId }, async ({ query }) => {
    await query("INSERT INTO secrets (org_id, id, name, type) VALUES ($1, $2, $3, 'token')", [c.orgId, secretId, `s-${secretId.slice(-8)}`]);
    for (const [valueId, { envId, plain }] of values) {
      const enc = encrypt(ring, { purpose: 'secret-value', orgId: c.orgId, secretId, environmentId: envId }, new Secret(plain));
      await query('INSERT INTO secret_values (org_id, id, secret_id, env_id, value_enc) VALUES ($1, $2, $3, $4, $5)', [c.orgId, valueId, secretId, envId, enc]);
    }
    const hb = encrypt(ring, { purpose: 'heartbeat-token', orgId: c.orgId, checkId }, new Secret(token));
    await query(
      `INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, run_from, heartbeat_token_hash, heartbeat_token_enc)
       VALUES ($1, $2, $3, 'heartbeat', $4, 30, '{}', $5, $6)`,
      [c.orgId, checkId, c.serviceId, JSON.stringify({ cron: '0 2 * * *', tz: 'UTC', grace_min: 15 }), createHash('sha256').update(token).digest(), hb],
    );
    await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'ru', 'Europe/Moscow')", [userId, `${userId}@example.invalid`]);
    await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'engineer', 'all', '{}')", [c.orgId, userId]);
    const sealed = encrypt(ring, { purpose: 'invite-token', orgId: c.orgId, inviteId }, new Secret(`dz_inv_${randomUUID()}`)).toString('base64');
    const [row] = await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'invite_email', $2::jsonb) RETURNING id", [
      c.orgId,
      JSON.stringify({ v: 1, inviteId, locale: 'ru', token: sealed }),
    ]);
    return String(row?.['id']);
  });
  await app.user(userId, async ({ query }) => {
    const totp = encrypt(ring, { purpose: 'totp-secret', userId }, new Secret('JBSWY3DPEHPK3PXP'));
    await query('INSERT INTO user_credentials (user_id, totp_secret_enc, totp_enabled_at) VALUES ($1, $2, now())', [userId, totp]);
    for (let i = 0; i < 3; i += 1) await query('INSERT INTO backup_codes (id, user_id, code_hash) VALUES ($1, $2, $3)', [uuidv7(), userId, MAC(ring.activeKeyId)]);
    await query(
      "INSERT INTO email_codes (id, user_id, purpose, email, code_mac, expires_at) VALUES ($1, $2, 'login', $3, $4, now() + interval '10 minutes')",
      [uuidv7(), userId, `${userId}@example.invalid`, MAC(ring.activeKeyId)],
    );
  });
  return { c, secretId, values, checkId, userId, outboxId };
}

interface Stored {
  readonly values: Map<string, Buffer>;
  readonly heartbeat: Buffer;
  readonly totp: Buffer;
}

async function stored(x: Fixture): Promise<Stored> {
  const [values, heartbeat] = await app.tenant(x.c.orgId, async ({ query }) => [
    await query('SELECT id, value_enc FROM secret_values WHERE org_id = $1', [x.c.orgId]),
    await query('SELECT heartbeat_token_enc FROM checks WHERE org_id = $1 AND id = $2', [x.c.orgId, x.checkId]),
  ]);
  const [totp] = await app.user(x.userId, ({ query }) => query('SELECT totp_secret_enc FROM user_credentials WHERE user_id = $1', [x.userId]));
  const bytes = (value: unknown): Buffer => {
    if (!Buffer.isBuffer(value)) throw new Error('not bytea');
    return value;
  };
  return {
    values: new Map(values.map((row) => [String(row['id']), bytes(row['value_enc'])])),
    heartbeat: bytes(heartbeat[0]?.['heartbeat_token_enc']),
    totp: bytes(totp?.['totp_secret_enc']),
  };
}

const audits = (x: Fixture) =>
  app.tenant(x.c.orgId, ({ query }) =>
    query('SELECT actor_type, actor_id, action, object_type, object_id, env_id, diff, source FROM audit_log WHERE org_id = $1 AND action = $2 ORDER BY object_type, env_id NULLS FIRST', [
      x.c.orgId,
      AUDIT_ACTION,
    ]),
  );

const job = (options: { dryRun?: boolean; orgIds?: readonly string[]; batchSize?: number } = {}): Promise<RekeyReport> =>
  new Rekey({ store: rekeyStore(app, system), keyring: switched, logger: silentLogger, dryRun: options.dryRun ?? false, ...options }).run();

const columnOf = (report: RekeyReport, name: string) => report.columns.find((c) => c.column === name);

describe('rekey against the database', () => {
  it('a dry run counts every column per key and changes nothing', async () => {
    const x = await fixture(before);
    const was = await stored(x);
    const report = await job({ dryRun: true, orgIds: [x.c.orgId] });
    const now = await stored(x);
    for (const [valueId, enc] of was.values) expect(now.values.get(valueId)?.equals(enc)).toBe(true);
    expect(now.heartbeat.equals(was.heartbeat) && now.totp.equals(was.totp)).toBe(true);
    expect(await audits(x)).toEqual([]);
    expect(columnOf(report, 'secret_values.value_enc')).toMatchObject({ keys: { k1: 2 }, stale: 2, rewritten: 0, unreadable: 0 });
    expect(columnOf(report, 'checks.heartbeat_token_enc')).toMatchObject({ keys: { k1: 1 }, stale: 1 });
    expect(columnOf(report, 'user_credentials.totp_secret_enc')).toMatchObject({ keys: { k1: 1 }, stale: 1 });
    expect(columnOf(report, 'outbox.invite_email.token pending')).toMatchObject({ keys: { k1: 1 }, stale: 1 });
    expect(columnOf(report, 'backup_codes.code_hash unused')).toMatchObject({ keys: { k1: 3 }, stale: 3 });
    expect(columnOf(report, 'email_codes.code_mac open')).toMatchObject({ keys: { k1: 1 }, stale: 1 });
    expect(report).toMatchObject({ companies: 1, failedCompanies: 0, accounts: 1, failedAccounts: 0 });
    expect(verdictOf(report)).toBe('left');
  });

  it('rewrites the envelopes of a company and its member under the active key, audits each, and the next run finds nothing stale', async () => {
    const x = await fixture(before);
    // pages of one row: every value is a transaction of its own
    const report = await job({ orgIds: [x.c.orgId], batchSize: 1 });
    expect(columnOf(report, 'secret_values.value_enc')).toMatchObject({ stale: 2, rewritten: 2, conflicts: 0, unreadable: 0 });
    expect(columnOf(report, 'checks.heartbeat_token_enc')).toMatchObject({ stale: 1, rewritten: 1 });
    expect(columnOf(report, 'user_credentials.totp_secret_enc')).toMatchObject({ stale: 1, rewritten: 1 });

    const now = await stored(x);
    for (const [valueId, { envId, plain }] of x.values) {
      const enc = now.values.get(valueId);
      expect(enc === undefined ? null : envelopeKeyId(enc)).toBe('k2');
      expect(enc === undefined ? null : decrypt(only2, { purpose: 'secret-value', orgId: x.c.orgId, secretId: x.secretId, environmentId: envId }, enc).expose()).toBe(plain);
    }
    expect(decrypt(only2, { purpose: 'heartbeat-token', orgId: x.c.orgId, checkId: x.checkId }, now.heartbeat).expose()).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(decrypt(only2, { purpose: 'totp-secret', userId: x.userId }, now.totp).expose()).toBe('JBSWY3DPEHPK3PXP');

    const diff = { before: { key_id: 'k1' }, after: { key_id: 'k2' } };
    const envId = [...x.values.values()].find((v) => v.envId !== null)?.envId;
    expect(await audits(x)).toEqual([
      { actor_type: 'system', actor_id: null, action: AUDIT_ACTION, object_type: 'check', object_id: x.checkId, env_id: null, diff, source: AUDIT_SOURCE },
      { actor_type: 'system', actor_id: null, action: AUDIT_ACTION, object_type: 'secret', object_id: x.secretId, env_id: null, diff, source: AUDIT_SOURCE },
      { actor_type: 'system', actor_id: null, action: AUDIT_ACTION, object_type: 'secret', object_id: x.secretId, env_id: envId, diff, source: AUDIT_SOURCE },
    ]);
    const account = await app.user(x.userId, ({ query }) =>
      query('SELECT action, object_type, object_id, diff, source FROM account_audit_log WHERE user_id = $1 AND action = $2', [x.userId, AUDIT_ACTION]),
    );
    expect(account).toEqual([{ action: AUDIT_ACTION, object_type: 'totp', object_id: null, diff, source: AUDIT_SOURCE }]);

    // the second run: nothing to rewrite; only the pending letter still needs k1 (no role may rewrite a payload)
    const again = await job({ orgIds: [x.c.orgId] });
    expect(columnOf(again, 'secret_values.value_enc')).toMatchObject({ keys: { k2: 2 }, stale: 0, rewritten: 0 });
    expect(columnOf(again, 'checks.heartbeat_token_enc')).toMatchObject({ keys: { k2: 1 }, stale: 0 });
    expect(columnOf(again, 'user_credentials.totp_secret_enc')).toMatchObject({ keys: { k2: 1 }, stale: 0 });
    expect(columnOf(again, 'outbox.invite_email.token pending')).toMatchObject({ keys: { k1: 1 }, stale: 1 });
    expect(verdictOf(again)).toBe('left');
    expect((await audits(x)).length).toBe(3);

    // once the letter is sent (the relay's role moves the state), nothing blocks the removal of k1
    await system.system(({ query }) => query("UPDATE outbox SET status = 'sent' WHERE org_id = $1 AND id = $2", [x.c.orgId, x.outboxId]));
    const done = await job({ orgIds: [x.c.orgId] });
    expect(columnOf(done, 'outbox.invite_email.token final')).toMatchObject({ keys: { k1: 1 } });
    expect(verdictOf(done)).toBe('done');
  });

  it('the compare-and-set writes nothing, and audits nothing, when the stored bytes are not the old ones', async () => {
    const x = await fixture(before);
    const was = await stored(x);
    const [valueId, value] = [...x.values][0] ?? [];
    if (valueId === undefined || value === undefined) throw new Error('no value');
    const old = was.values.get(valueId);
    const next = encrypt(switched, { purpose: 'secret-value', orgId: x.c.orgId, secretId: x.secretId, environmentId: value.envId }, new Secret(value.plain));
    const diff = JSON.stringify({ before: { key_id: 'k1' }, after: { key_id: 'k2' } });
    const stale = encrypt(before, { purpose: 'secret-value', orgId: x.c.orgId, secretId: x.secretId, environmentId: value.envId }, new Secret(value.plain));
    const lost = await app.tenant(x.c.orgId, ({ query }) => query(SECRET_VALUE_WRITE_SQL, [x.c.orgId, valueId, next, stale, AUDIT_ACTION, diff, AUDIT_SOURCE]));
    expect(lost).toEqual([]);
    expect((await stored(x)).values.get(valueId)?.equals(old ?? Buffer.alloc(0))).toBe(true);
    expect(await audits(x)).toEqual([]);
    const won = await app.tenant(x.c.orgId, ({ query }) => query(SECRET_VALUE_WRITE_SQL, [x.c.orgId, valueId, next, old, AUDIT_ACTION, diff, AUDIT_SOURCE]));
    expect(won).toEqual([{ object_id: x.secretId }]);
    expect((await stored(x)).values.get(valueId)?.equals(next)).toBe(true);
  });

  it('a value under a key the keyring lacks is unreadable and left as it is', async () => {
    const x = await fixture(foreign);
    const was = await stored(x);
    const report = await job({ orgIds: [x.c.orgId] });
    expect(columnOf(report, 'secret_values.value_enc')).toMatchObject({ keys: { k0: 2 }, stale: 2, rewritten: 0, unreadable: 2 });
    expect(columnOf(report, 'user_credentials.totp_secret_enc')).toMatchObject({ unreadable: 1 });
    expect(report.unreadableRows.map((r) => r.id).sort()).toEqual([...x.values.keys(), x.checkId, x.userId].sort());
    const now = await stored(x);
    for (const [valueId, enc] of was.values) expect(now.values.get(valueId)?.equals(enc)).toBe(true);
    expect(verdictOf(report)).toBe('left');
  });

  it('without orgIds dozor_system lists every company and the run reaches this one', async () => {
    const x = await fixture(before);
    const report = await job({ batchSize: 2 });
    expect(report.failedCompanies).toBe(0);
    expect(report.failedAccounts).toBe(0);
    expect(report.companies).toBeGreaterThanOrEqual(1);
    const now = await stored(x);
    expect([...now.values.values()].map((enc) => envelopeKeyId(enc))).toEqual(['k2', 'k2']);
    expect(envelopeKeyId(now.totp)).toBe('k2');
  });
});
