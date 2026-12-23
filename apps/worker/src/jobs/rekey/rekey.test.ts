// The rekey job against the in-memory tables of fake.test-support.ts: what it rewrites, how it pages, the compare-and-set, the report.
import { randomBytes } from 'node:crypto';
import { decrypt, encrypt, envelopeKeyId } from '@dozor/crypto/envelope';
import { type Keyring, parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { describe, expect, it } from 'vitest';
import type { Logger } from '../../logger.ts';
import { type Fake, fakeStore, id } from './fake.test-support.ts';
import {
  AUDIT_ACTION,
  AUDIT_SOURCE,
  COMPANIES_SQL,
  COMPANY_SQL,
  DryRunWriteError,
  HEARTBEAT_AUDIT_OBJECT,
  HEARTBEAT_TOKEN_WRITE_SQL,
  LOCK_COMPANY_SQL,
  MAX_BATCH_SIZE,
  MAX_SAMPLES,
  READ_STATEMENTS,
  readOnlyStore,
  Rekey,
  type RekeyOptions,
  type RekeyReport,
  SECRET_VALUE_WRITE_SQL,
  SECRET_VALUES_SQL,
  TOTP_WRITE_SQL,
} from './rekey.ts';
import { EXIT_CODES, formatReport, verdictOf } from './report.ts';

const K0 = randomBytes(32).toString('base64');
const K1 = randomBytes(32).toString('base64');
const K2 = randomBytes(32).toString('base64');
/** Before the rotation, step 2 of it (k2 active, k1 decrypt), and after it (k2 alone). */
const before = parseKeyring(`k1:active:${K1}`);
const switched = parseKeyring(`k2:active:${K2},k1:decrypt:${K1}`);
const only2 = parseKeyring(`k2:active:${K2}`);
const foreign = parseKeyring(`k0:active:${K0}`);

const ORG_A = id(1);
const ORG_B = id(2);
const USER = id(100);

const WRITES: readonly string[] = [SECRET_VALUE_WRITE_SQL, HEARTBEAT_TOKEN_WRITE_SQL, TOTP_WRITE_SQL];

interface Logged {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly text: string;
}

function recorder(): { logger: Logger; lines: Logged[] } {
  const lines: Logged[] = [];
  const text = (...parts: unknown[]): string => JSON.stringify(parts, (_key, value: unknown) => (value instanceof Error ? `${value.name}: ${value.message}` : value));
  return {
    lines,
    logger: {
      info: (event, fields) => lines.push({ level: 'info', event, text: text(fields) }),
      warn: (event, fields) => lines.push({ level: 'warn', event, text: text(fields) }),
      error: (event, error, fields) => lines.push({ level: 'error', event, text: text(error, fields) }),
    },
  };
}

function secretValue(f: Fake, ring: Keyring, orgId: string, n: number, plain: string, envId: string | null = null): string {
  const rowId = id(1000 + n);
  const secretId = id(2000 + n);
  const enc = encrypt(ring, { purpose: 'secret-value', orgId, secretId, environmentId: envId }, new Secret(plain));
  f.secretValues.push({ orgId, id: rowId, secretId, envId, enc });
  return rowId;
}

function heartbeat(f: Fake, ring: Keyring, orgId: string, n: number, token: string): string {
  const checkId = id(3000 + n);
  f.checks.push({ orgId, id: checkId, enc: encrypt(ring, { purpose: 'heartbeat-token', orgId, checkId }, new Secret(token)) });
  return checkId;
}

function totp(f: Fake, ring: Keyring, userId: string, orgIds: readonly string[], secret: string): void {
  f.totp.set(userId, encrypt(ring, { purpose: 'totp-secret', userId }, new Secret(secret)));
  for (const orgId of orgIds) f.members.push({ orgId, userId });
}

const plainOf = (f: Fake, rowId: string): string => {
  const row = f.secretValues.find((r) => r.id === rowId);
  if (row === undefined) throw new Error('no such row');
  return decrypt(only2, { purpose: 'secret-value', orgId: row.orgId, secretId: row.secretId, environmentId: row.envId }, row.enc).expose();
};

async function run(f: Fake, options: Partial<RekeyOptions> = {}): Promise<{ report: RekeyReport; logged: Logged[] }> {
  const { logger, lines } = recorder();
  const report = await new Rekey({ store: f.store, keyring: switched, logger, dryRun: false, ...options }).run();
  return { report, logged: lines };
}

const column = (report: RekeyReport, name: string) => {
  const found = report.columns.find((c) => c.column === name);
  if (found === undefined) throw new Error(`no column ${name}`);
  return found;
};

describe('rekey: rewrite', () => {
  it('rewrites every stale envelope under the active key with the same plaintext, audits each, and leaves the active ones alone', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    const common = secretValue(f, before, ORG_A, 1, 'common value');
    const scoped = secretValue(f, before, ORG_A, 2, 'production value', id(50));
    const current = secretValue(f, switched, ORG_A, 3, 'already new');
    const currentBytes = Buffer.from(f.secretValues[2]?.enc ?? Buffer.alloc(0));
    const checkId = heartbeat(f, before, ORG_A, 1, 'heartbeat token');
    totp(f, before, USER, [ORG_A], 'JBSWY3DPEHPK3PXP');

    const { report } = await run(f);

    expect(f.secretValues.map((r) => envelopeKeyId(r.enc))).toEqual(['k2', 'k2', 'k2']);
    expect([plainOf(f, common), plainOf(f, scoped), plainOf(f, current)]).toEqual(['common value', 'production value', 'already new']);
    expect(f.secretValues[2]?.enc.equals(currentBytes)).toBe(true);
    const check = f.checks[0];
    expect(check === undefined ? null : decrypt(only2, { purpose: 'heartbeat-token', orgId: ORG_A, checkId }, check.enc).expose()).toBe('heartbeat token');
    const totpEnc = f.totp.get(USER);
    expect(totpEnc === undefined ? null : decrypt(only2, { purpose: 'totp-secret', userId: USER }, totpEnc).expose()).toBe('JBSWY3DPEHPK3PXP');

    // exactly the stale rows were written, each with its audit row
    const writes = f.calls.filter((c) => WRITES.includes(c.sql));
    expect(writes.map((c) => c.values[0])).toEqual([ORG_A, ORG_A, ORG_A, USER]);
    expect(writes.some((c) => c.values[1] === current)).toBe(false);
    const diff = JSON.stringify({ before: { key_id: 'k1' }, after: { key_id: 'k2' } });
    expect(f.audits).toEqual([
      { table: 'audit_log', owner: ORG_A, values: [id(2001), null, AUDIT_ACTION, diff, AUDIT_SOURCE] },
      { table: 'audit_log', owner: ORG_A, values: [id(2002), id(50), AUDIT_ACTION, diff, AUDIT_SOURCE] },
      { table: 'audit_log', owner: ORG_A, values: [checkId, AUDIT_ACTION, diff, AUDIT_SOURCE] },
      { table: 'account_audit_log', owner: USER, values: [AUDIT_ACTION, diff, AUDIT_SOURCE] },
    ]);

    expect(column(report, 'secret_values.value_enc')).toMatchObject({ keys: { k1: 2, k2: 1 }, stale: 2, rewritten: 2, conflicts: 0, unreadable: 0 });
    expect(column(report, 'checks.heartbeat_token_enc')).toMatchObject({ keys: { k1: 1 }, stale: 1, rewritten: 1 });
    expect(column(report, 'user_credentials.totp_secret_enc')).toMatchObject({ keys: { k1: 1 }, stale: 1, rewritten: 1 });
    expect(report).toMatchObject({ companies: 1, failedCompanies: 0, accounts: 1, failedAccounts: 0, stopped: false, activeKeyId: 'k2', keyIds: ['k2', 'k1'] });
    expect(verdictOf(report)).toBe('done');
    expect(EXIT_CODES[verdictOf(report)]).toBe(0);
  });

  it('takes the company row FOR KEY SHARE once per transaction that writes, before its first write, and none in one that does not', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    secretValue(f, before, ORG_A, 1, 'a');
    secretValue(f, before, ORG_A, 2, 'b');
    secretValue(f, switched, ORG_A, 3, 'c');
    await run(f, { batchSize: 2 });
    const tenant = f.calls.filter((c) => c.where === `org:${ORG_A}`);
    const transactions = [...new Set(tenant.map((c) => c.tx))].map((tx) => tenant.filter((c) => c.tx === tx).map((c) => c.sql));
    expect(transactions[0]).toEqual([SECRET_VALUES_SQL, LOCK_COMPANY_SQL, SECRET_VALUE_WRITE_SQL, SECRET_VALUE_WRITE_SQL]);
    expect(transactions[1]).toEqual([SECRET_VALUES_SQL]);
    for (const statements of transactions) {
      const writes = statements.filter((sql) => WRITES.includes(sql)).length;
      expect(statements.filter((sql) => sql === LOCK_COMPANY_SQL)).toHaveLength(writes > 0 ? 1 : 0);
    }
  });

  it('writes nothing for a company that is gone at the lock; its rows stay counted as left', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    secretValue(f, before, ORG_A, 1, 'a');
    f.gone.add(ORG_A);
    const { report } = await run(f);
    expect(f.calls.some((c) => c.sql === SECRET_VALUE_WRITE_SQL)).toBe(false);
    expect(column(report, 'secret_values.value_enc')).toMatchObject({ stale: 1, rewritten: 0 });
    expect(verdictOf(report)).toBe('left');
  });
});

describe('rekey: batches', () => {
  it('reads at most batchSize rows per transaction and moves the cursor to the last key of a page', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    const rows = [1, 2, 3, 4, 5].map((n) => secretValue(f, before, ORG_A, n, `v${String(n)}`));
    const { report } = await run(f, { batchSize: 2 });
    const reads = f.calls.filter((c) => c.sql === SECRET_VALUES_SQL);
    expect(reads.map((c) => c.values)).toEqual([
      [ORG_A, null, 2],
      [ORG_A, rows[1], 2],
      [ORG_A, rows[3], 2],
    ]);
    // every page is a transaction of its own, and its writes are in it
    expect(new Set(reads.map((c) => c.tx)).size).toBe(3);
    for (const read of reads) {
      const writes = f.calls.filter((c) => c.tx === read.tx && c.sql === SECRET_VALUE_WRITE_SQL);
      expect(writes.length).toBeLessThanOrEqual(2);
    }
    expect(column(report, 'secret_values.value_enc').rewritten).toBe(5);
  });

  it('a page exactly full asks once more and stops at the empty one', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    const rows = [1, 2, 3, 4].map((n) => secretValue(f, before, ORG_A, n, 'v'));
    await run(f, { batchSize: 2 });
    expect(f.calls.filter((c) => c.sql === SECRET_VALUES_SQL).map((c) => c.values[1])).toEqual([null, rows[1], rows[3]]);
  });

  it('pages through the companies with the same size, in order of id', async () => {
    const f = fakeStore();
    f.orgs = [id(3), id(1), id(2)];
    const { report } = await run(f, { batchSize: 2 });
    expect(f.calls.filter((c) => c.sql === COMPANIES_SQL).map((c) => c.values)).toEqual([
      [null, 2],
      [id(2), 2],
    ]);
    expect(report.companies).toBe(3);
    const order = [...new Set(f.calls.filter((c) => c.where.startsWith('org:')).map((c) => c.where))];
    expect(order).toEqual([`org:${id(1)}`, `org:${id(2)}`, `org:${id(3)}`]);
  });

  it('walks each member once, also a member of several companies, after the companies', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A, ORG_B];
    totp(f, before, USER, [ORG_A, ORG_B], 'JBSWY3DPEHPK3PXP');
    const { report } = await run(f);
    expect(f.calls.filter((c) => c.where === `user:${USER}` && c.sql === TOTP_WRITE_SQL)).toHaveLength(1);
    expect(report.accounts).toBe(1);
    const lastCompany = f.calls.findLastIndex((c) => c.where.startsWith('org:'));
    const firstUser = f.calls.findIndex((c) => c.where.startsWith('user:'));
    expect(firstUser).toBeGreaterThan(lastCompany);
  });

  it('refuses a batch size out of 1..MAX_BATCH_SIZE and a list of companies that is empty or not ids', () => {
    const f = fakeStore();
    const { logger } = recorder();
    const make = (options: Partial<RekeyOptions>) => () => new Rekey({ store: f.store, keyring: switched, logger, dryRun: false, ...options });
    for (const batchSize of [0, -1, 1.5, Number.NaN, MAX_BATCH_SIZE + 1, Number.POSITIVE_INFINITY]) expect(make({ batchSize })).toThrow(RangeError);
    expect(make({ batchSize: 1 })).not.toThrow();
    expect(make({ batchSize: MAX_BATCH_SIZE })).not.toThrow();
    expect(make({ orgIds: [] })).toThrow(RangeError);
    expect(make({ orgIds: ['not-a-company'] })).toThrow(RangeError);
  });

  it('an --org company that does not exist is reported as missing, walks nothing, and never makes the run DONE', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    secretValue(f, before, ORG_A, 1, 'a');
    const { report } = await run(f, { orgIds: [ORG_A, ORG_B] });
    expect(report).toMatchObject({ companies: 1, failedCompanies: 0, missingCompanies: [ORG_B] });
    expect(f.calls.filter((c) => c.where === `org:${ORG_B}`).map((c) => c.sql)).toEqual([COMPANY_SQL]);
    expect(column(report, 'secret_values.value_enc').rewritten).toBe(1);
    expect(verdictOf(report)).toBe('failed');
    const text = formatReport(report);
    expect(text).toContain(`  ${ORG_B}`);
    expect(text).toContain('result: FAILED, a company of --org does not exist: check the ids');
    // the same alone, in a dry run: nothing at all is walked, still no DONE
    const g = fakeStore();
    const alone = (await run(g, { orgIds: [ORG_B], dryRun: true })).report;
    expect(alone).toMatchObject({ companies: 0, missingCompanies: [ORG_B] });
    expect(EXIT_CODES[verdictOf(alone)]).toBe(1);
  });

  it('counts a page only after its transaction committed: a commit that fails counts no rewrite and fails the company', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    secretValue(f, before, ORG_A, 1, 'a');
    totp(f, before, USER, [], 'JBSWY3DPEHPK3PXP');
    f.members.push({ orgId: ORG_B, userId: USER });
    f.orgs.push(ORG_B);
    f.failCommit.add(`org:${ORG_A}`);
    f.failCommit.add(`user:${USER}`);
    const { report } = await run(f);
    expect(f.calls.filter((c) => c.sql === SECRET_VALUE_WRITE_SQL || c.sql === TOTP_WRITE_SQL)).toHaveLength(2);
    expect(column(report, 'secret_values.value_enc')).toMatchObject({ keys: {}, stale: 0, rewritten: 0 });
    expect(column(report, 'user_credentials.totp_secret_enc')).toMatchObject({ keys: {}, stale: 0, rewritten: 0 });
    expect(report).toMatchObject({ companies: 1, failedCompanies: 1, accounts: 0, failedAccounts: 1 });
    expect(verdictOf(report)).toBe('failed');
  });

  it('an instance runs once: a second run would add to the counts of the first', async () => {
    const f = fakeStore();
    const job = new Rekey({ store: f.store, keyring: switched, logger: recorder().logger, dryRun: true });
    await job.run();
    await expect(job.run()).rejects.toThrow('runs once');
  });

  it('with orgIds walks those companies only and never lists the companies as dozor_system', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A, ORG_B];
    secretValue(f, before, ORG_A, 1, 'a');
    secretValue(f, before, ORG_B, 2, 'b');
    const { report } = await run(f, { orgIds: [ORG_B.toUpperCase(), ORG_B] });
    expect(f.calls.some((c) => c.where === 'system')).toBe(false);
    expect(f.secretValues.map((r) => envelopeKeyId(r.enc))).toEqual(['k1', 'k2']);
    expect(report.companies).toBe(1);
  });
});

describe('rekey: compare-and-set', () => {
  it('a value changed between the read and the write wins: counted as a conflict, left for the next run, not audited', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    const rowId = secretValue(f, before, ORG_A, 1, 'old value');
    const row = f.secretValues[0];
    let raced = false;
    f.beforeWrite = (table, written) => {
      if (raced || table !== 'secret_values' || written !== rowId || row === undefined) return;
      raced = true;
      // an instance that still writes under k1 replaces the value meanwhile
      row.enc = encrypt(before, { purpose: 'secret-value', orgId: ORG_A, secretId: row.secretId, environmentId: null }, new Secret('new value'));
    };
    const first = (await run(f)).report;
    expect(column(first, 'secret_values.value_enc')).toMatchObject({ stale: 1, rewritten: 0, conflicts: 1 });
    expect(row === undefined ? null : envelopeKeyId(row.enc)).toBe('k1');
    expect(f.audits).toEqual([]);
    expect(verdictOf(first)).toBe('left');
    expect(EXIT_CODES[verdictOf(first)]).toBe(3);

    const second = (await run(f)).report;
    expect(column(second, 'secret_values.value_enc')).toMatchObject({ stale: 1, rewritten: 1, conflicts: 0 });
    expect(plainOf(f, rowId)).toBe('new value');
    expect(verdictOf(second)).toBe('done');
  });

  it('the same for a heartbeat token and a TOTP secret', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    const checkId = heartbeat(f, before, ORG_A, 1, 'token');
    totp(f, before, USER, [ORG_A], 'JBSWY3DPEHPK3PXP');
    f.beforeWrite = (table) => {
      if (table === 'checks') {
        const check = f.checks[0];
        if (check !== undefined) check.enc = encrypt(before, { purpose: 'heartbeat-token', orgId: ORG_A, checkId }, new Secret('other'));
      }
      if (table === 'user_credentials') f.totp.set(USER, encrypt(before, { purpose: 'totp-secret', userId: USER }, new Secret('KRSXG5CTMVRXEZLU')));
    };
    const { report } = await run(f);
    expect(column(report, 'checks.heartbeat_token_enc')).toMatchObject({ stale: 1, rewritten: 0, conflicts: 1 });
    expect(column(report, 'user_credentials.totp_secret_enc')).toMatchObject({ stale: 1, rewritten: 0, conflicts: 1 });
    expect(f.audits).toEqual([]);
  });
});

describe('rekey: dry run, unreadable rows, what is only counted', () => {
  it('a dry run reads and decrypts but writes nothing and takes no lock', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    secretValue(f, before, ORG_A, 1, 'a');
    secretValue(f, before, ORG_A, 2, 'b');
    secretValue(f, foreign, ORG_A, 3, 'c');
    heartbeat(f, before, ORG_A, 1, 't');
    totp(f, before, USER, [ORG_A], 'JBSWY3DPEHPK3PXP');
    const snapshot = f.secretValues.map((r) => Buffer.from(r.enc));
    const { report } = await run(f, { dryRun: true });
    expect(f.calls.some((c) => WRITES.includes(c.sql) || c.sql === LOCK_COMPANY_SQL)).toBe(false);
    expect(f.secretValues.every((r, i) => snapshot[i]?.equals(r.enc) === true)).toBe(true);
    expect(column(report, 'secret_values.value_enc')).toMatchObject({ keys: { k0: 1, k1: 2 }, stale: 3, rewritten: 0, unreadable: 1 });
    expect(report.dryRun).toBe(true);
    expect(verdictOf(report)).toBe('left');
    const text = formatReport(report).join('\n');
    expect(text).toContain('DRY RUN');
    expect(text).toMatch(/secret_values\.value_enc +stale 3, would rewrite 2, unreadable 1, left 3/);
  });

  it('the store of a dry run passes the reads and refuses every other statement before it reaches the database', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    const guarded = readOnlyStore(f.store);
    await expect(guarded.system((q) => q(COMPANIES_SQL, [null, 10]))).resolves.toEqual([{ id: ORG_A }]);
    for (const sql of [LOCK_COMPANY_SQL, SECRET_VALUE_WRITE_SQL, HEARTBEAT_TOKEN_WRITE_SQL, 'DELETE FROM secret_values']) {
      await expect(guarded.tenant(ORG_A, (q) => q(sql, [ORG_A]))).rejects.toBeInstanceOf(DryRunWriteError);
    }
    await expect(guarded.user(USER, (q) => q(TOTP_WRITE_SQL, [USER]))).rejects.toBeInstanceOf(DryRunWriteError);
    expect(f.calls.map((c) => c.sql)).toEqual([COMPANIES_SQL]);
    // every statement a run sends that is not a write or the lock is in the list of reads
    for (const sql of READ_STATEMENTS) expect(/^\s*(?:SELECT)\b/i.test(sql) && !/FOR (?:KEY )?(?:SHARE|UPDATE)/i.test(sql)).toBe(true);
  });

  it('audits a heartbeat token as its own object, never as `check` (read by the service timeline and the orphan janitor)', () => {
    expect(HEARTBEAT_AUDIT_OBJECT).toBe('heartbeat_token');
    expect(HEARTBEAT_TOKEN_WRITE_SQL).toContain(`'${HEARTBEAT_AUDIT_OBJECT}', c.id::text`);
    for (const sql of [HEARTBEAT_TOKEN_WRITE_SQL, SECRET_VALUE_WRITE_SQL]) expect(sql).not.toMatch(/'(?:check|service)'/);
  });

  it('a dry run with nothing stale is done', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    secretValue(f, switched, ORG_A, 1, 'a');
    const { report } = await run(f, { dryRun: true });
    expect(verdictOf(report)).toBe('done');
  });

  it('a value under a key missing from the keyring, or damaged, is counted unreadable with its ids, never written', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    const lost = secretValue(f, foreign, ORG_A, 1, 'lost');
    const damaged = secretValue(f, before, ORG_A, 2, 'damaged');
    const row = f.secretValues[1];
    if (row !== undefined) row.enc[row.enc.length - 1] = (row.enc[row.enc.length - 1] ?? 0) ^ 1;
    const { report } = await run(f);
    expect(f.calls.some((c) => c.sql === SECRET_VALUE_WRITE_SQL)).toBe(false);
    expect(column(report, 'secret_values.value_enc')).toMatchObject({ keys: { k0: 1, k1: 1 }, stale: 2, rewritten: 0, unreadable: 2 });
    expect(report.unreadableRows).toEqual([
      { column: 'secret_values.value_enc', orgId: ORG_A, id: lost },
      { column: 'secret_values.value_enc', orgId: ORG_A, id: damaged },
    ]);
    expect(verdictOf(report)).toBe('left');
    expect(formatReport(report).join('\n')).toContain(`secret_values.value_enc company ${ORG_A} row ${lost}`);
  });

  it('keeps at most MAX_SAMPLES unreadable rows in the report but counts them all', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    for (let n = 1; n <= MAX_SAMPLES + 5; n += 1) secretValue(f, foreign, ORG_A, n, 'x');
    const { report } = await run(f);
    expect(report.unreadableRows).toHaveLength(MAX_SAMPLES);
    expect(column(report, 'secret_values.value_enc').unreadable).toBe(MAX_SAMPLES + 5);
  });

  it('counts invite letters by status and key, never writes them: a pending one under an old key is left, a final one does not block', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    const token = (ring: Keyring, inviteId: string): string =>
      encrypt(ring, { purpose: 'invite-token', orgId: ORG_A, inviteId }, new Secret('dz_inv_token')).toString('base64');
    f.outbox.push(
      { orgId: ORG_A, id: 7, status: 'pending', token: token(before, id(70)) },
      { orgId: ORG_A, id: 8, status: 'pending', token: token(switched, id(71)) },
      { orgId: ORG_A, id: 9, status: 'sent', token: token(before, id(72)) },
      { orgId: ORG_A, id: 10, status: 'expired', token: null },
    );
    const { report } = await run(f, { batchSize: 3 });
    expect(column(report, 'outbox.invite_email.token pending')).toMatchObject({ keys: { k1: 1, k2: 1 }, stale: 1, rewritten: 0 });
    expect(column(report, 'outbox.invite_email.token final')).toMatchObject({ keys: { '?': 1, k1: 1 }, stale: 2 });
    expect(verdictOf(report)).toBe('left');
    const text = formatReport(report).join('\n');
    expect(text).toMatch(/outbox\.invite_email\.token pending +stale 1, left 1 +\(not rewritten/);
    expect(text).toMatch(/outbox\.invite_email\.token final +stale 2, left 0/);
    // the outbox cursor is the bigint id as text
    expect(f.calls.filter((c) => c.sql.includes('FROM outbox')).map((c) => c.values[1])).toEqual([null, '9']);

    f.outbox.splice(0, 1);
    expect(verdictOf((await run(f)).report)).toBe('done');
  });

  it('counts the MACs of the members (unused backup codes, open email codes) per key; they never block', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    f.members.push({ orgId: ORG_A, userId: USER });
    f.backupCodes.set(USER, { k1: 8, k2: 2 });
    f.emailCodes.set(USER, { k1: 1, 'not a key!': 1 });
    const { report } = await run(f);
    expect(column(report, 'backup_codes.code_hash unused')).toMatchObject({ keys: { k1: 8, k2: 2 }, stale: 8 });
    expect(column(report, 'email_codes.code_mac open')).toMatchObject({ keys: { '?': 1, k1: 1 }, stale: 2 });
    expect(verdictOf(report)).toBe('done');
    expect(formatReport(report).join('\n')).toMatch(/backup_codes\.code_hash unused +stale 8, left 0 +\(MAC, cannot be re-keyed/);
  });
});

describe('rekey: failures, stop, secrets', () => {
  it('a company that fails is logged with its id and counted; the next ones are done; the verdict is failed', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A, ORG_B];
    secretValue(f, before, ORG_A, 1, 'a');
    secretValue(f, before, ORG_B, 2, 'b');
    f.failing.add(`org:${ORG_A}`);
    const { report, logged } = await run(f);
    expect(report).toMatchObject({ companies: 1, failedCompanies: 1 });
    expect(f.secretValues.map((r) => envelopeKeyId(r.enc))).toEqual(['k1', 'k2']);
    expect(logged.filter((l) => l.level === 'error').map((l) => l.event)).toEqual(['rekey.company_failed']);
    expect(logged[0]?.text).toContain(ORG_A);
    expect(verdictOf(report)).toBe('failed');
    expect(EXIT_CODES.failed).toBe(1);
  });

  it('an account that fails is counted and logged without its id', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    totp(f, before, USER, [ORG_A], 'JBSWY3DPEHPK3PXP');
    f.failing.add(`user:${USER}`);
    const { report, logged } = await run(f);
    expect(report).toMatchObject({ accounts: 0, failedAccounts: 1 });
    expect(logged.map((l) => l.event)).toEqual(['rekey.account_failed']);
    expect(logged[0]?.text).not.toContain(USER);
    expect(verdictOf(report)).toBe('failed');
  });

  it('a row the database returns in a wrong shape fails its company (fail closed), it is not skipped', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    f.secretValues.push({ orgId: ORG_A, id: 'not-an-id', secretId: id(9), envId: null, enc: Buffer.from('x') });
    const { report } = await run(f);
    expect(report.failedCompanies).toBe(1);
  });

  it('a stop before the run, or during it, ends it as stopped without failing a company', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A, ORG_B];
    secretValue(f, before, ORG_A, 1, 'a');
    secretValue(f, before, ORG_B, 2, 'b');
    const aborted = new AbortController();
    aborted.abort();
    const early = (await run(f, { signal: aborted.signal })).report;
    expect(early).toMatchObject({ stopped: true, companies: 0, failedCompanies: 0 });
    expect(f.calls).toEqual([]);
    expect(verdictOf(early)).toBe('failed');

    const during = new AbortController();
    f.beforeWrite = () => during.abort();
    const late = (await run(f, { signal: during.signal })).report;
    expect(late).toMatchObject({ stopped: true, failedCompanies: 0, accounts: 0 });
    expect(f.calls.some((c) => c.where === `org:${ORG_B}`)).toBe(false);
  });

  it('never puts a plaintext or an envelope into a log line or the report', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A, ORG_B];
    const plains = ['secret-plaintext-1', 'secret-plaintext-2', 'heartbeat-plaintext', 'JBSWY3DPEHPK3PXP'];
    secretValue(f, before, ORG_A, 1, plains[0] ?? '');
    secretValue(f, foreign, ORG_A, 2, plains[1] ?? '');
    heartbeat(f, before, ORG_A, 1, plains[2] ?? '');
    totp(f, before, USER, [ORG_A], plains[3] ?? '');
    f.failing.add(`org:${ORG_B}`);
    const envelopes = [...f.secretValues.map((r) => r.enc), ...f.checks.map((c) => c.enc)];
    const { report, logged } = await run(f);
    const everything = [...formatReport(report), ...logged.map((l) => l.text), JSON.stringify(report)].join('\n');
    for (const plain of plains) expect(everything).not.toContain(plain);
    for (const enc of envelopes) {
      expect(everything).not.toContain(enc.toString('base64'));
      expect(everything).not.toContain(enc.toString('hex'));
    }
    expect(everything).not.toContain(K1);
    expect(everything).not.toContain(K2);
  });
});

describe('rekey report', () => {
  it('prints the keys per column, the counts, and the result line of each verdict', async () => {
    const f = fakeStore();
    f.orgs = [ORG_A];
    secretValue(f, before, ORG_A, 1, 'a');
    const done = formatReport((await run(f)).report);
    expect(done[0]).toBe('rekey run: stale values rewritten');
    expect(done[1]).toBe('active key k2; keys in ENCRYPTION_KEY: k2, k1');
    // as read, before this run wrote
    expect(done).toContain(`  ${'secret_values.value_enc'.padEnd('outbox.invite_email.token pending'.length)}  k1=1`);
    expect(done).toContain(`  ${'checks.heartbeat_token_enc'.padEnd('outbox.invite_email.token pending'.length)}  -`);
    expect(done.join('\n')).toMatch(/secret_values\.value_enc +stale 1, rewritten 1, conflicts 0, unreadable 0, left 0/);
    expect(done).toContain('result: DONE, nothing that needs a key other than k2 is left');
    expect(done.join('\n')).toContain('./dozor.sh rotate-key count');

    f.failing.add(`org:${ORG_A}`);
    expect(formatReport((await run(f)).report)).toContain('result: FAILED, the run did not reach every company and account (see the log): run again');
  });
});
