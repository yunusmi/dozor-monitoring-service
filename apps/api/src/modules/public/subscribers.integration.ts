// The cap on subscribers per page over HTTP against the real database of a slot (T-274): a full page refuses every address alike with
// 409 limit_reached (no enumeration), a stop or an expired request frees a place, a confirm that would take a place is refused when
// the page is full, and parallel requests at the cap never pass it (the page row is locked).
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appDatabase, type Company, createCompany, createPerson, KEY } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import type { AnySubscriptionMail, SubscriptionMailer } from './mail.ts';
import { publicModule } from './module.ts';
import { CONFIRM_TTL_SECONDS } from './settings.ts';

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly body: Record<string, unknown> & { error?: { code: string } };
}

const CAP = 2;
const sent: AnySubscriptionMail[] = [];
const mailer: SubscriptionMailer = { send: (mail) => void sent.push(mail) };
const tag = randomUUID().slice(0, 8);
let db: ApiDatabase;
let app: INestApplication;
let base = '';
// Real time: the database stamps created_at with its own clock, the cap compares it with the clock of the API.
let now = new Date();
let company: Company;

async function post(path: string, body: unknown): Promise<Answer> {
  const response = await fetch(`${base}/public/v1/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, text, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

const subscribe = (slug: string, email: string): Promise<Answer> => post(`${slug}/subscribe`, { type: 'email', value: email, component_ids: [] });

/** The token of the last mail to an address (`confirm` or `unsubscribe`). */
function token(email: string, purpose: 'confirm' | 'unsubscribe'): string {
  const mail = sent.filter((m) => m.to === email).at(-1);
  const url = mail === undefined ? undefined : purpose === 'confirm' ? ('confirmUrl' in mail ? mail.confirmUrl : undefined) : mail.unsubscribeUrl;
  const value = url === undefined ? null : new URL(url).searchParams.get(purpose);
  if (value === null) throw new Error(`no ${purpose} mail for the address`);
  return value;
}

async function addPage(): Promise<{ id: string; slug: string }> {
  const id = uuidv7();
  const slug = `cap-${randomUUID().slice(0, 8)}`;
  await db.tenant(company.orgId, ({ query, orgId }) =>
    query(`INSERT INTO status_pages (org_id, id, name, slug, options) VALUES ($1, $2, 'Capped', $3, '{}'::jsonb)`, [orgId, id, slug]),
  );
  return { id, slug };
}

/** Rows of a page that are not stopped (pending or confirmed). */
async function active(pageId: string): Promise<number> {
  const [row] = await db.tenant(company.orgId, ({ query, orgId }) =>
    query('SELECT count(*)::int AS n FROM subscribers WHERE org_id = $1 AND page_id = $2 AND unsubscribed_at IS NULL', [orgId, pageId]),
  );
  return Number(row?.['n']);
}

const address = (name: string): string => `${name}-${tag}@example.org`;

beforeAll(async () => {
  db = appDatabase();
  company = await createCompany(db, await createPerson(db));
  const settings = {
    linkKeys: [randomBytes(32)],
    publicUrl: 'https://status.example.test',
    smtp: { host: '127.0.0.1', port: 1025, tlsMode: 'plain-loopback' as const, user: null, password: null, from: 'x@example.test' },
  };
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    clock: () => now,
    modules: [
      {
        name: 'public',
        module: publicModule({
          settings,
          mailer,
          subscribersPerPage: CAP,
          limits: { address: { limit: 10_000, windowMs: 60_000 }, email: { limit: 100, windowMs: 60_000 } },
        }),
      },
    ],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await db.close();
});

beforeEach(() => {
  now = new Date();
});

describe('subscribers per page', () => {
  it('a full page refuses every address with the same 409, also one that is subscribed; nothing stored, no mail', async () => {
    const page = await addPage();
    expect((await subscribe(page.slug, address('a1'))).status).toBe(202);
    expect((await subscribe(page.slug, address('a2'))).status).toBe(202);
    const mails = sent.length;
    const stranger = await subscribe(page.slug, address('a3'));
    const known = await subscribe(page.slug, address('a1'));
    expect(stranger.status, stranger.text).toBe(409);
    expect(stranger.body.error?.code).toBe('limit_reached');
    // No enumeration: the answer does not depend on the address.
    expect(known.status).toBe(409);
    expect(known.text).toBe(stranger.text);
    expect(sent.length).toBe(mails);
    expect(await active(page.id)).toBe(CAP);
    // RSS stores nothing and takes no place: it still answers.
    expect((await post(`${page.slug}/subscribe`, { type: 'rss', component_ids: [] })).status).toBe(202);
  });

  it('a stop frees a place', async () => {
    const page = await addPage();
    await subscribe(page.slug, address('b1'));
    await subscribe(page.slug, address('b2'));
    expect((await subscribe(page.slug, address('b3'))).status).toBe(409);
    expect((await post(`${page.slug}/subscriptions/unsubscribe`, { token: token(address('b1'), 'unsubscribe') })).status).toBe(200);
    expect((await subscribe(page.slug, address('b3'))).status).toBe(202);
    expect(await active(page.id)).toBe(CAP);
  });

  it('a request whose link has expired holds no place; one millisecond before, it still does', async () => {
    const page = await addPage();
    await subscribe(page.slug, address('c1'));
    await subscribe(page.slug, address('c2'));
    // created_at is the database's time of the insert (microseconds; a Date keeps the milliseconds)
    const [row] = await db.tenant(company.orgId, ({ query, orgId }) =>
      query('SELECT min(created_at) AS first, max(created_at) AS last FROM subscribers WHERE org_id = $1 AND page_id = $2', [orgId, page.id]),
    );
    const first = row?.['first'];
    const last = row?.['last'];
    if (!(first instanceof Date) || !(last instanceof Date)) throw new Error('no rows');
    now = new Date(first.getTime() + CONFIRM_TTL_SECONDS * 1000 - 1);
    expect((await subscribe(page.slug, address('c3'))).status).toBe(409);
    now = new Date(last.getTime() + CONFIRM_TTL_SECONDS * 1000 + 1);
    expect((await subscribe(page.slug, address('c3'))).status).toBe(202);
    expect((await subscribe(page.slug, address('c4'))).status).toBe(202);
    expect((await subscribe(page.slug, address('c5'))).status).toBe(409);
  });

  it('a confirm that would take a place is refused when the page is full; a request that holds one confirms at the cap', async () => {
    const page = await addPage();
    const x = address('x');
    expect((await subscribe(page.slug, x)).status).toBe(202);
    expect((await post(`${page.slug}/subscriptions/confirm`, { token: token(x, 'confirm') })).status).toBe(200);
    expect((await post(`${page.slug}/subscriptions/unsubscribe`, { token: token(x, 'unsubscribe') })).status).toBe(200);
    // Asked again after the stop: stopped until the new link is opened, so it holds no place yet.
    now = new Date(Date.now() + 2000);
    expect((await subscribe(page.slug, x)).status).toBe(202);
    const again = token(x, 'confirm');
    expect((await subscribe(page.slug, address('y'))).status).toBe(202);
    expect((await subscribe(page.slug, address('z'))).status).toBe(202);
    const refused = await post(`${page.slug}/subscriptions/confirm`, { token: again });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.error?.code).toBe('limit_reached');
    expect((await post(`${page.slug}/subscriptions/confirm`, { token: token(address('y'), 'confirm') })).status).toBe(200);
    expect(await active(page.id)).toBe(CAP);
    // A place is freed: the old link of x now confirms.
    expect((await post(`${page.slug}/subscriptions/unsubscribe`, { token: token(address('z'), 'unsubscribe') })).status).toBe(200);
    expect((await post(`${page.slug}/subscriptions/confirm`, { token: again })).status).toBe(200);
    expect(await active(page.id)).toBe(CAP);
  });

  it('parallel requests at the cap: exactly one takes the last place', async () => {
    const page = await addPage();
    expect((await subscribe(page.slug, address('p0'))).status).toBe(202);
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => subscribe(page.slug, address(`p${String(i + 1)}`))));
    const statuses = answers.map((a) => a.status).sort();
    expect(statuses).toEqual([202, 409, 409, 409, 409, 409, 409, 409]);
    expect(await active(page.id)).toBe(CAP);
  });
});
