// The cap on subscribers per page over HTTP against the real database of a slot (T-274): only confirmed, not stopped subscribers hold
// a place; a full page refuses every address alike with 409 limit_reached; whether an address has a row never changes an answer (the
// enumeration probe of review I-1); a stop frees a place; a confirm that would take a place is refused when the page is full; parallel
// confirms at the cap never pass it (the page row is locked).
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

const confirm = (slug: string, email: string): Promise<Answer> => post(`${slug}/subscriptions/confirm`, { token: token(email, 'confirm') });
const unsubscribe = (slug: string, email: string): Promise<Answer> => post(`${slug}/subscriptions/unsubscribe`, { token: token(email, 'unsubscribe') });

/** Subscribes and confirms an address. */
async function member(slug: string, email: string): Promise<void> {
  expect((await subscribe(slug, email)).status).toBe(202);
  expect((await confirm(slug, email)).status).toBe(200);
}

async function addPage(): Promise<{ id: string; slug: string }> {
  const id = uuidv7();
  const slug = `cap-${randomUUID().slice(0, 8)}`;
  await db.tenant(company.orgId, ({ query, orgId }) =>
    query(`INSERT INTO status_pages (org_id, id, name, slug, options) VALUES ($1, $2, 'Capped', $3, '{}'::jsonb)`, [orgId, id, slug]),
  );
  return { id, slug };
}

/** Confirmed, not stopped subscribers of a page (the places held). */
async function held(pageId: string): Promise<number> {
  const [row] = await db.tenant(company.orgId, ({ query, orgId }) =>
    query('SELECT count(*)::int AS n FROM subscribers WHERE org_id = $1 AND page_id = $2 AND unsubscribed_at IS NULL AND confirmed_at IS NOT NULL', [orgId, pageId]),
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
  it('a full page refuses every address with the same 409, also a subscribed one; nothing stored, no mail', async () => {
    const page = await addPage();
    await member(page.slug, address('a1'));
    await member(page.slug, address('a2'));
    const mails = sent.length;
    const stranger = await subscribe(page.slug, address('a3'));
    const known = await subscribe(page.slug, address('a1'));
    expect(stranger.status, stranger.text).toBe(409);
    expect(stranger.body.error?.code).toBe('limit_reached');
    expect(known.status).toBe(409);
    expect(known.text).toBe(stranger.text);
    expect(sent.length).toBe(mails);
    expect(await held(page.id)).toBe(CAP);
    // RSS stores nothing and takes no place: it still answers.
    expect((await post(`${page.slug}/subscribe`, { type: 'rss', component_ids: [] })).status).toBe(202);
  });

  it('I-1 probe: whether an address has a row (none, pending, stopped) never changes the answers to it or to the next address', async () => {
    const x = address('probe-x');
    const transcripts: string[] = [];
    for (const state of ['none', 'pending', 'stopped'] as const) {
      // the same page each time: one place of two taken by somebody else
      const page = await addPage();
      await member(page.slug, address(`probe-m-${state}`));
      if (state !== 'none') await subscribe(page.slug, x);
      if (state === 'stopped') {
        await confirm(page.slug, x);
        await unsubscribe(page.slug, x);
      }
      now = new Date(Date.now() + 2000);
      const first = await subscribe(page.slug, x);
      const second = await subscribe(page.slug, address(`probe-f-${state}`));
      transcripts.push(JSON.stringify([first.status, first.text, second.status, second.text]));
    }
    expect(transcripts[0]).toBe(JSON.stringify([202, '{"accepted":true}', 202, '{"accepted":true}']));
    expect(new Set(transcripts).size).toBe(1);
  });

  it('unconfirmed requests hold no place: many may wait, only CAP confirm; a stop frees a place', async () => {
    const page = await addPage();
    for (const name of ['u1', 'u2', 'u3', 'u4']) expect((await subscribe(page.slug, address(name))).status).toBe(202);
    expect((await confirm(page.slug, address('u1'))).status).toBe(200);
    expect((await confirm(page.slug, address('u2'))).status).toBe(200);
    const refused = await confirm(page.slug, address('u3'));
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.error?.code).toBe('limit_reached');
    // a confirmed row confirms again (same answer as before), it takes no second place
    expect((await confirm(page.slug, address('u1'))).status).toBe(200);
    expect((await subscribe(page.slug, address('u5'))).status).toBe(409);
    expect((await unsubscribe(page.slug, address('u1'))).status).toBe(200);
    expect((await confirm(page.slug, address('u3'))).status).toBe(200);
    expect(await held(page.id)).toBe(CAP);
  });

  it('a stopped address asking again takes a place only at its confirm, when one is free', async () => {
    const page = await addPage();
    const x = address('x');
    await member(page.slug, x);
    expect((await unsubscribe(page.slug, x)).status).toBe(200);
    now = new Date(Date.now() + 2000);
    expect((await subscribe(page.slug, x)).status).toBe(202);
    await member(page.slug, address('y'));
    await member(page.slug, address('z'));
    const refused = await confirm(page.slug, x);
    expect(refused.status, refused.text).toBe(409);
    expect((await unsubscribe(page.slug, address('z'))).status).toBe(200);
    expect((await confirm(page.slug, x)).status).toBe(200);
    expect(await held(page.id)).toBe(CAP);
  });

  it('parallel confirms at the cap: exactly one takes the last place', async () => {
    const page = await addPage();
    await member(page.slug, address('c0'));
    const waiting = Array.from({ length: 8 }, (_, i) => address(`c${String(i + 1)}`));
    for (const email of waiting) expect((await subscribe(page.slug, email)).status).toBe(202);
    const answers = await Promise.all(waiting.map((email) => confirm(page.slug, email)));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409, 409, 409, 409, 409, 409, 409]);
    expect(await held(page.id)).toBe(CAP);
  });
});
