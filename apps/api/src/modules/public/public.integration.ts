// The page of a custom domain (T-294) over HTTP against the real database of a slot: only a verified domain answers, through the RLS
// policy lookup_public; unknown, unverified and malformed names are one 404.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, type Company, createCompany, createPerson, KEY } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import type { SubscriptionMailer } from './mail.ts';
import { publicModule } from './module.ts';

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string } };
}

const silent: SubscriptionMailer = { send: () => undefined };
let db: ApiDatabase;
let app: INestApplication;
let base = '';
let now = new Date(Date.UTC(2026, 11, 5, 12, 0, 0));
let a: Company;
let b: Company;
const tag = randomUUID().slice(0, 8);
const verified = `status-${tag}.example.org`;
const claimed = `claimed-${tag}.example.org`;
const slugA = `dom-a-${tag}`;
const slugB = `dom-b-${tag}`;
const slugC = `dom-c-${tag}`;
let pageB = '';

async function get(path: string): Promise<Answer> {
  const response = await fetch(`${base}${path}`);
  const text = await response.text();
  let body: Answer['body'] = {};
  try {
    body = text === '' ? {} : (JSON.parse(text) as Answer['body']);
  } catch {
    body = {};
  }
  return { status: response.status, headers: response.headers, text, body };
}

async function addPage(company: Company, slug: string, domain: string | null, verifiedAt: Date | null): Promise<string> {
  const id = uuidv7();
  await db.tenant(company.orgId, (tenant) =>
    tenant.query(`INSERT INTO status_pages (org_id, id, name, slug, custom_domain, domain_verified_at, options) VALUES ($1, $2, 'Page', $3, $4, $5, '{}'::jsonb)`, [
      company.orgId,
      id,
      slug,
      domain,
      verifiedAt,
    ]),
  );
  return id;
}

beforeAll(async () => {
  db = appDatabase();
  const owner = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, owner);
  // Company A names both domains and has proven neither; company B has proven `verified`.
  await addPage(a, slugA, verified, null);
  await addPage(a, slugC, claimed, null);
  pageB = await addPage(b, slugB, verified, now);
  const settings = { linkKeys: [randomBytes(32)], publicUrl: 'https://status.example.test', smtp: null };
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    clock: () => now,
    modules: [{ name: 'public', module: publicModule({ settings, mailer: silent }) }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('page of a custom domain', () => {
  it('a verified domain answers its page under both prefixes, cacheable for 30 s', async () => {
    for (const prefix of ['/public/v1', '/api/public/v1']) {
      const found = await get(`${prefix}/domains/${verified}`);
      expect(found.status, found.text).toBe(200);
      expect(found.body).toEqual({ page: slugB });
      expect(found.headers.get('cache-control')).toBe('public, max-age=30');
      expect(found.headers.get('access-control-allow-origin')).toBe('*');
    }
  });

  it('the Host as a browser sends it: upper case, a port, a final dot', async () => {
    for (const host of [verified.toUpperCase(), `${verified}:443`, `${verified}.`, `${verified}.:8443`]) {
      const found = await get(`/public/v1/domains/${encodeURIComponent(host)}`);
      expect(found.status, host).toBe(200);
      expect(found.body).toEqual({ page: slugB });
    }
  });

  it('unverified and unknown names are the same 404', async () => {
    const unverified = await get(`/public/v1/domains/${claimed}`);
    const unknown = await get(`/public/v1/domains/nobody-${tag}.example.org`);
    expect(unverified.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(unverified.text).toBe(unknown.text);
    expect(unverified.body.error?.code).toBe('not_found');
    expect(unverified.headers.get('cache-control')).toBe(unknown.headers.get('cache-control'));
    // A page that names a domain without proving it never shows up through it, even when another company proved the same name.
    expect((await get(`/public/v1/domains/${verified}`)).body).toEqual({ page: slugB });
  });

  it('malformed or hostile names are 400 or 404, never a page', async () => {
    const hostile = [
      '127.0.0.1',
      'localhost',
      '%5B%3A%3A1%5D',
      `${encodeURIComponent(`${verified}/../x`)}`,
      encodeURIComponent(`user@${verified}`),
      encodeURIComponent(`${verified}' OR '1'='1`),
      encodeURIComponent(`${verified}\r\nx: 1`),
      `${verified}%00`,
      'x'.repeat(300),
      encodeURIComponent('статус.рф'),
      slugB,
    ];
    for (const host of hostile) {
      const answer = await get(`/public/v1/domains/${host}`);
      expect([400, 404], host).toContain(answer.status);
      expect(answer.body['page'], host).toBeUndefined();
    }
  });

  it('a domain no longer verified stops answering once the 30 s of the cache are over', async () => {
    await db.tenant(b.orgId, (tenant) => tenant.query('UPDATE status_pages SET domain_verified_at = NULL WHERE org_id = $1 AND id = $2', [b.orgId, pageB]));
    expect((await get(`/public/v1/domains/${verified}`)).status).toBe(200);
    now = new Date(now.getTime() + 30_000);
    expect((await get(`/public/v1/domains/${verified}`)).status).toBe(404);
    // The page itself is still there under its slug.
    expect((await get(`/public/v1/${slugB}/status`)).status).toBe(200);
  });

  it('a page named `domains` keeps its badge and its RSS feed (the page routes are bound first)', async () => {
    // The global setup migrates this slot afresh, so the slug is free.
    await addPage(a, 'domains', null, null);
    for (const prefix of ['/public/v1', '/api/public/v1']) {
      const badge = await get(`${prefix}/domains/badge.svg`);
      expect(badge.status, badge.text).toBe(200);
      expect(badge.headers.get('content-type')).toContain('image/svg+xml');
      // T-269: the feed is a route of the controller now, bound before the domain look-up
      const feed = await get(`${prefix}/domains/feed.rss`);
      expect(feed.status, feed.text).toBe(200);
      expect(feed.headers.get('content-type')).toBe('application/rss+xml; charset=utf-8');
    }
  });
});
