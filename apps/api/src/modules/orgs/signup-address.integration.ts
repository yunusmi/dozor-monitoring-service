// T-461 against the real database of the slot (test/vitest.integration.config.ts): POST /orgs records the address of its client in
// org_signups in the transaction that creates the company, the full address (IPv6 is grouped by /64 only when it is read), an IPv4-mapped
// address as IPv4; a request without a usable address still creates the company, with no row and a log line without the address. The app
// role cannot read org_signups: the rows are read by the owner of the tables, which lifts FORCE row level security in a transaction that
// is rolled back.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Inject, Injectable, type INestApplication, Module } from '@nestjs/common';
import { Org } from '@dozor/contracts/orgs';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, createPerson, KEY, type Person } from '../../../test/support.ts';
import { DATABASE_PACKAGE, url } from '../../../test/slots.ts';
import type { AuthRequest, Authenticator, Principal } from '../../app/auth.ts';
import { createApi } from '../../app/bootstrap.ts';
import { createLogger } from '../../app/logger.ts';
import { type ApiDatabase, DATABASE } from '../../app/tokens.ts';
import { hasSecondFactor } from '../auth/company-mfa.ts';
import { defineAuthCore } from '../auth/core.ts';
import { SETTINGS } from '../auth/integration-support.ts';
import { defineOrgsModule } from './module.ts';

/** `x-test-user` is the signed-in person (the stub of orgs.integration.ts). */
@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  constructor(@Inject(DATABASE) private readonly database: ApiDatabase) {}
  async authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers['x-test-user'];
    if (typeof user !== 'string') return null;
    const secondFactor = await this.database.user(user, (scope) => hasSecondFactor(scope, user));
    return { kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web', secondFactor };
  }
}

const core = defineAuthCore({ settings: SETTINGS, mailer: { send: () => undefined } });
const orgs = defineOrgsModule(core, { delivery: { deliver: () => Promise.resolve() }, previewEmail: 'full', mfaSwitch: 'own_second_factor' });
class HeaderOrgs {}
Module({ imports: [orgs], providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })(HeaderOrgs);

interface PgClient {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}
const pgClient = (role: 'dozor_owner'): PgClient => {
  const { Client } = createRequire(`${DATABASE_PACKAGE}package.json`)('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  return new Client({ connectionString: url(role) });
};

interface Stored {
  readonly ip: string;
  /** created_at of the row equals that of the company: now() is the start of a transaction, so both came from one. */
  readonly sameTransaction: boolean;
}

/** The sign-up row of a company as the owner sees it; nothing is changed (the transaction is rolled back). */
async function storedOf(orgId: string): Promise<Stored | null> {
  const client = pgClient('dozor_owner');
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE public.orgs NO FORCE ROW LEVEL SECURITY');
    await client.query('ALTER TABLE public.org_signups NO FORCE ROW LEVEL SECURITY');
    const { rows } = await client.query(
      'SELECT host(s.ip) AS ip, s.created_at = o.created_at AS same FROM public.org_signups s JOIN public.orgs o ON o.id = s.org_id WHERE s.org_id = $1',
      [orgId],
    );
    const row = rows[0];
    return row === undefined ? null : { ip: String(row['ip']), sameTransaction: row['same'] === true };
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
}

let db: ApiDatabase;
let app: INestApplication;
let base = '';
const logs: string[] = [];

beforeAll(async () => {
  db = appDatabase();
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger((_level, line) => void logs.push(line)),
    modules: [{ name: 'orgs', module: HeaderOrgs, authenticators: [HeaderAuthenticator] }],
    // The test names its client in X-Forwarded-For, as a proxy of TRUSTED_PROXIES would.
    trustedProxies: ['127.0.0.1'],
    limits: { address: { limit: 100_000, windowMs: 60_000 }, caller: { limit: 100_000, windowMs: 60_000 } },
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});
afterAll(async () => {
  await app.close();
  await db.close();
});

const body = { name: 'Адрес Клуб', region: 'eu', timezone: 'Europe/Moscow', environments: [{ name: 'Production', key: 'production' }] };

/** POST /orgs from a client (X-Forwarded-For) or from the socket; the id of the new company. */
async function createOrg(person: Person, forwarded: string | null, key: string = randomUUID()): Promise<string> {
  const headers: Record<string, string> = { 'x-test-user': person.userId, 'content-type': 'application/json', 'idempotency-key': key };
  if (forwarded !== null) headers['x-forwarded-for'] = forwarded;
  const response = await fetch(`${base}/api/v1/orgs`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await response.text();
  expect(response.status, text).toBe(201);
  return Org.parse(JSON.parse(text)).id;
}

describe('POST /orgs records the address it was created from (T-461)', () => {
  it('stores the full IPv6 address in the transaction that creates the company: two addresses of one /64 stay two', async () => {
    const person = await createPerson(db);
    const first = await createOrg(person, '2001:db8:1:2:aaaa::7');
    const second = await createOrg(person, '2001:db8:1:2:bbbb::8');
    expect(await storedOf(first)).toEqual({ ip: '2001:db8:1:2:aaaa::7', sameTransaction: true });
    expect(await storedOf(second)).toEqual({ ip: '2001:db8:1:2:bbbb::8', sameTransaction: true });
  });

  it('stores an IPv4 client as it is, the socket without a proxy, and an IPv4-mapped address of any spelling as IPv4', async () => {
    const person = await createPerson(db);
    expect(await storedOf(await createOrg(person, '203.0.113.7'))).toMatchObject({ ip: '203.0.113.7' });
    expect(await storedOf(await createOrg(person, null))).toMatchObject({ ip: '127.0.0.1' });
    expect(await storedOf(await createOrg(person, '::ffff:198.51.100.7'))).toMatchObject({ ip: '198.51.100.7' });
    expect(await storedOf(await createOrg(person, '::ffff:c633:6408'))).toMatchObject({ ip: '198.51.100.8' });
    expect(await storedOf(await createOrg(person, 'fe80::1%eth0'))).toMatchObject({ ip: 'fe80::1' });
  });

  it('creates the company without a row when the client names no usable address, and logs the company only', async () => {
    const person = await createPerson(db);
    const before = logs.length;
    const orgId = await createOrg(person, 'not-an-address');
    expect(await storedOf(orgId)).toBeNull();
    // the company is complete: its owner and environment are there
    const owner = await db.tenant(orgId, ({ models, transaction }) => models.Membership.count({ where: { userId: person.userId, role: 'owner' }, transaction }));
    expect(owner).toBe(1);
    const lines = logs.slice(before).filter((line) => line.includes('orgs.signup_address_unknown'));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ level: 'warn', event: 'orgs.signup_address_unknown', fields: { orgId } });
    expect(logs.slice(before).join('\n')).not.toContain('not-an-address');
  });

  it('a replay of the same Idempotency-Key writes no second row and does not fail', async () => {
    const person = await createPerson(db);
    const key = randomUUID();
    const orgId = await createOrg(person, '203.0.113.9', key);
    expect(await createOrg(person, '203.0.113.10', key)).toBe(orgId);
    expect(await storedOf(orgId)).toEqual({ ip: '203.0.113.9', sameTransaction: true });
  });
});
