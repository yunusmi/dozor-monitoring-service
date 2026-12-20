// Lasting links of subscriber mail over HTTP against the real database of a slot (T-270): links of format v2 are checked against the
// hashes stored on the subscriber (migration 0004-12), never against a key, and find the page by company and page id, never by slug.
// Two API instances share the database: one before and one after a change of STATUS_LINK_KEYS (the old key gone).
import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appDatabase, type Company, createCompany, createPerson, KEY } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { readLinkV2, signLink } from './links.ts';
import type { AnySubscriptionMail, SubscriptionMailer } from './mail.ts';
import { publicModule } from './module.ts';
import { CONFIRM_TTL_SECONDS } from './settings.ts';

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly body: Record<string, unknown> & { error?: { code: string } };
}

const OLD_KEY = randomBytes(32);
const NEW_KEY = randomBytes(32);
const sent: AnySubscriptionMail[] = [];
const mailer: SubscriptionMailer = { send: (mail) => void sent.push(mail) };
const tag = randomUUID().slice(0, 8);
let db: ApiDatabase;
/** STATUS_LINK_KEYS = OLD_KEY (before the change) and NEW_KEY alone (after it: the old key is gone). */
const apps: { before?: INestApplication; after?: INestApplication } = {};
const bases = { before: '', after: '' };
let now = new Date();
let company: Company;

async function start(keys: Buffer[]): Promise<{ app: INestApplication; base: string }> {
  const settings = {
    linkKeys: keys,
    publicUrl: 'https://status.example.test',
    smtp: { host: '127.0.0.1', port: 1025, tlsMode: 'plain-loopback' as const, user: null, password: null, from: 'x@example.test' },
  };
  const app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    clock: () => now,
    modules: [{ name: 'public', module: publicModule({ settings, mailer, limits: { address: { limit: 10_000, windowMs: 60_000 }, email: { limit: 100, windowMs: 60_000 } } }) }],
  });
  await app.listen(0, '127.0.0.1');
  return { app, base: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

async function post(instance: 'before' | 'after', path: string, body: unknown): Promise<Answer> {
  const response = await fetch(`${bases[instance]}/public/v1/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, text, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

const subscribe = (slug: string, email: string): Promise<Answer> => post('before', `${slug}/subscribe`, { type: 'email', value: email, component_ids: [] });
const confirmBy = (instance: 'before' | 'after', slug: string, token: string): Promise<Answer> => post(instance, `${slug}/subscriptions/confirm`, { token });
const unsubscribeBy = (instance: 'before' | 'after', slug: string, token: string): Promise<Answer> => post(instance, `${slug}/subscriptions/unsubscribe`, { token });

/** The token of the last mail to an address. */
function token(email: string, purpose: 'confirm' | 'unsubscribe'): string {
  const mail = sent.filter((m) => m.to === email).at(-1);
  const url = mail === undefined ? undefined : purpose === 'confirm' ? ('confirmUrl' in mail ? mail.confirmUrl : undefined) : mail.unsubscribeUrl;
  const value = url === undefined ? null : new URL(url).searchParams.get(purpose);
  if (value === null) throw new Error(`no ${purpose} mail for the address`);
  return value;
}

async function addPage(): Promise<{ id: string; slug: string }> {
  const id = uuidv7();
  const slug = `lnk-${randomUUID().slice(0, 8)}`;
  await db.tenant(company.orgId, ({ query, orgId }) => query(`INSERT INTO status_pages (org_id, id, name, slug, options) VALUES ($1, $2, 'Links', $3, '{}'::jsonb)`, [orgId, id, slug]));
  return { id, slug };
}

async function subscriber(email: string): Promise<Record<string, unknown>> {
  const [row] = await db.tenant(company.orgId, ({ query, orgId }) =>
    query(`SELECT id, confirmed_at, unsubscribed_at, confirm_hash, confirm_issued_at,
                  (SELECT string_agg(encode(l.link_hash, 'hex'), ',' ORDER BY l.created_at) FROM unsubscribe_links l WHERE l.org_id = s.org_id AND l.subscriber_id = s.id) AS unsubscribe_hashes
             FROM subscribers s WHERE org_id = $1 AND value = $2`, [orgId, email]),
  );
  if (row === undefined) throw new Error('no subscriber');
  return row;
}

const address = (name: string): string => `${name}-${tag}@example.org`;
const hashOf = (value: string): Buffer => createHash('sha256').update('dozor/status-link/v2/hash\n').update(value).digest();

beforeAll(async () => {
  db = appDatabase();
  company = await createCompany(db, await createPerson(db));
  const before = await start([OLD_KEY]);
  const after = await start([NEW_KEY]);
  apps.before = before.app;
  apps.after = after.app;
  bases.before = before.base;
  bases.after = after.base;
});

afterAll(async () => {
  await apps.before?.close();
  await apps.after?.close();
  await db.close();
});

beforeEach(() => {
  now = new Date();
});

describe('lasting subscriber links (T-270)', () => {
  it('only hashes are stored: the confirm hash with its issue time, the unsubscribe hash; no column holds a token', async () => {
    const page = await addPage();
    const email = address('stored');
    expect((await subscribe(page.slug, email)).status).toBe(202);
    const row = await subscriber(email);
    const confirm = token(email, 'confirm');
    const stop = token(email, 'unsubscribe');
    expect(row['confirm_hash']).toEqual(hashOf(confirm));
    expect(row['unsubscribe_hashes']).toBe(hashOf(stop).toString('hex'));
    expect(row['confirm_issued_at']).toEqual(now);
    const secrets = [confirm, stop].map((t) => t.split('.')[2] ?? '');
    const [all] = await db.tenant(company.orgId, ({ query, orgId }) =>
      query(
        `SELECT to_jsonb(s)::text || coalesce((SELECT string_agg(to_jsonb(l)::text, '') FROM unsubscribe_links l WHERE l.org_id = s.org_id AND l.subscriber_id = s.id), '') AS row
           FROM subscribers s WHERE org_id = $1 AND value = $2`,
        [orgId, email],
      ),
    );
    for (const secret of secrets) {
      expect(secret).toHaveLength(43);
      expect(String(all?.['row'])).not.toContain(secret);
      expect(String(all?.['row'])).not.toContain(Buffer.from(secret, 'base64url').toString('hex'));
    }
  });

  it('an old unsubscribe link survives the change of key: the old key gone, the link still stops the subscriber, any number of times', async () => {
    const page = await addPage();
    const email = address('rotated');
    expect((await subscribe(page.slug, email)).status).toBe(202);
    expect((await confirmBy('before', page.slug, token(email, 'confirm'))).status).toBe(200);
    const old = token(email, 'unsubscribe');
    // the instance with only the new key never knew the old one: the answer comes from the stored hash
    now = new Date(Date.now() + 1000);
    const first = await unsubscribeBy('after', page.slug, old);
    expect(first.status, first.text).toBe(200);
    expect(first.body).toEqual({ unsubscribed: true });
    const stopped = (await subscriber(email))['unsubscribed_at'];
    expect(stopped).toEqual(now);
    // idempotent: the same answer, the first stop time stays
    now = new Date(Date.now() + 5000);
    expect((await unsubscribeBy('after', page.slug, old)).body).toEqual({ unsubscribed: true });
    expect((await unsubscribeBy('before', page.slug, old)).body).toEqual({ unsubscribed: true });
    expect((await subscriber(email))['unsubscribed_at']).toEqual(stopped);
  });

  it('the links survive a rename of the slug: the page is found by company and page id, whatever slug the path names', async () => {
    const page = await addPage();
    const email = address('renamed');
    expect((await subscribe(page.slug, email)).status).toBe(202);
    const confirm = token(email, 'confirm');
    const stop = token(email, 'unsubscribe');
    const renamed = `${page.slug}-new`;
    await db.tenant(company.orgId, ({ query, orgId }) => query('UPDATE status_pages SET slug = $3 WHERE org_id = $1 AND id = $2', [orgId, page.id, renamed]));
    // the old slug names no page any more; another page's slug is no help either
    const other = await addPage();
    const confirmed = await confirmBy('after', page.slug, confirm);
    expect(confirmed.status, confirmed.text).toBe(200);
    expect((await subscriber(email))['confirmed_at']).toBeInstanceOf(Date);
    expect((await unsubscribeBy('after', other.slug, stop)).status).toBe(200);
    expect((await subscriber(email))['unsubscribed_at']).toBeInstanceOf(Date);
  });

  it('a token works only for its own subscriber and its own purpose', async () => {
    const page = await addPage();
    const [a, b] = [address('own-a'), address('own-b')];
    for (const email of [a, b]) expect((await subscribe(page.slug, email)).status).toBe(202);
    const aConfirm = token(a, 'confirm');
    const aStop = token(a, 'unsubscribe');
    const bRow = await subscriber(b);
    // A's secret with B's ids: not B's hash
    const [, body = '', secret = ''] = aStop.split('.');
    const payload = Buffer.from(body, 'base64url');
    Buffer.from(String(bRow['id']).replaceAll('-', ''), 'hex').copy(payload, 33);
    const forged = `v2.${payload.toString('base64url')}.${secret}`;
    expect(readLinkV2(forged, 'unsubscribe')?.subscriberId).toBe(bRow['id']);
    expect((await unsubscribeBy('after', page.slug, forged)).body.error?.code).toBe('token_invalid');
    // the unsubscribe link does not confirm, the confirmation link does not stop
    expect((await confirmBy('after', page.slug, aStop)).body.error?.code).toBe('token_invalid');
    expect((await unsubscribeBy('after', page.slug, aConfirm)).body.error?.code).toBe('token_invalid');
    // a made-up subscriber, a made-up company: token_invalid, nothing written
    const ghost = Buffer.from(payload);
    randomBytes(16).copy(ghost, 33);
    expect((await unsubscribeBy('after', page.slug, `v2.${ghost.toString('base64url')}.${secret}`)).body.error?.code).toBe('token_invalid');
    randomBytes(16).copy(ghost, 1);
    expect((await unsubscribeBy('after', page.slug, `v2.${ghost.toString('base64url')}.${secret}`)).body.error?.code).toBe('token_invalid');
    for (const email of [a, b]) {
      const row = await subscriber(email);
      expect(row['confirmed_at']).toBeNull();
      expect(row['unsubscribed_at']).toBeNull();
    }
  });

  it('confirm: the newest link wins, it expires, a stop voids it', async () => {
    const page = await addPage();
    const email = address('confirm');
    expect((await subscribe(page.slug, email)).status).toBe(202);
    const first = token(email, 'confirm');
    now = new Date(Date.now() + 1000);
    expect((await subscribe(page.slug, email)).status).toBe(202);
    const second = token(email, 'confirm');
    expect(second).not.toBe(first);
    // both mails carry the same unsubscribe link
    expect(sent.filter((m) => m.to === email).map((m) => m.unsubscribeUrl)).toEqual([sent.at(-1)?.unsubscribeUrl, sent.at(-1)?.unsubscribeUrl]);
    expect((await confirmBy('after', page.slug, first)).body.error?.code).toBe('token_invalid');
    // exactly at the end of its life it has expired; just before, it confirms (and again, the same answer)
    const issued = now.getTime();
    now = new Date(issued + CONFIRM_TTL_SECONDS * 1000);
    expect((await confirmBy('after', page.slug, second)).body.error?.code).toBe('token_expired');
    now = new Date(issued + CONFIRM_TTL_SECONDS * 1000 - 1);
    expect((await confirmBy('after', page.slug, second)).body).toEqual({ confirmed: true });
    expect((await confirmBy('after', page.slug, second)).body).toEqual({ confirmed: true });
    // a stop clears the confirmation link: an old mail cannot subscribe the address again
    expect((await unsubscribeBy('after', page.slug, token(email, 'unsubscribe'))).status).toBe(200);
    const row = await subscriber(email);
    expect(row['confirm_hash']).toBeNull();
    expect(row['confirm_issued_at']).toBeNull();
    expect((await confirmBy('after', page.slug, second)).body.error?.code).toBe('token_invalid');
    expect((await subscriber(email))['unsubscribed_at']).toBeInstanceOf(Date);
  });

  it('a pending request after a stop: the old unsubscribe link voids the new confirmation link too', async () => {
    const page = await addPage();
    const email = address('again');
    expect((await subscribe(page.slug, email)).status).toBe(202);
    expect((await confirmBy('before', page.slug, token(email, 'confirm'))).status).toBe(200);
    const stop = token(email, 'unsubscribe');
    expect((await unsubscribeBy('before', page.slug, stop)).status).toBe(200);
    now = new Date(Date.now() + 1000);
    expect((await subscribe(page.slug, email)).status).toBe(202);
    const pending = token(email, 'confirm');
    expect((await unsubscribeBy('after', page.slug, stop)).status).toBe(200);
    expect((await confirmBy('after', page.slug, pending)).body.error?.code).toBe('token_invalid');
  });

  it('v1 links of mails sent before T-270 keep working while their key is listed, by the slug of their path', async () => {
    const page = await addPage();
    const email = address('v1');
    expect((await subscribe(page.slug, email)).status).toBe(202);
    expect((await confirmBy('before', page.slug, token(email, 'confirm'))).status).toBe(200);
    const subscriberId = String((await subscriber(email))['id']);
    const v1 = signLink([OLD_KEY], { purpose: 'unsubscribe', pageId: page.id, subscriberId, issuedAt: Math.floor(now.getTime() / 1000) });
    // the instance without the old key does not know it (documented: a v1 link lives as long as its key is listed)
    expect((await unsubscribeBy('after', page.slug, v1)).body.error?.code).toBe('token_invalid');
    expect((await unsubscribeBy('before', page.slug, v1)).body).toEqual({ unsubscribed: true });
    expect((await subscriber(email))['unsubscribed_at']).toBeInstanceOf(Date);
  });
});
