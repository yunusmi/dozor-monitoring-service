// The status page editor and the public status API over HTTP against the real database of a slot. The domain look-up is a stand-in
// (no network), the mailer a recorder.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { PublicComponent, PublicStatus } from '@dozor/contracts/public';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import type { DomainVerifier, VerifyOutcome, VerifyRequest } from '../domains/verifier.ts';
import type { SubscriptionMail, SubscriptionMailer } from '../public/mail.ts';
import { publicModule } from '../public/module.ts';
import { StatusPageAnswer } from './descriptors.ts';
import { statusModule } from './module.ts';

const USER_HEADER = 'x-test-user';

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers[USER_HEADER];
    if (typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' });
  }
}

@Module({ providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class AuthModule {}

class StandInVerifier implements DomainVerifier {
  next: VerifyOutcome = 'not_found';
  readonly seen: VerifyRequest[] = [];
  verify(request: VerifyRequest): Promise<VerifyOutcome> {
    this.seen.push(request);
    return Promise.resolve(this.next);
  }
}

class Recorder implements SubscriptionMailer {
  readonly sent: SubscriptionMail[] = [];
  send(mail: SubscriptionMail): void {
    this.sent.push(mail);
  }
}

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string } };
}

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let now = new Date(Date.UTC(2026, 11, 5, 12, 0, 0));
const verifier = new StandInVerifier();
const mailer = new Recorder();
let owner: Person;
let engineer: Person;
let viewer: Person;
let a: Company;
let b: Company;
let serviceId: string;
const slug = `acme-${randomUUID().slice(0, 6)}`;

async function call(path: string, options: { method?: string; body?: unknown; user?: Person | null; company?: Company; headers?: Record<string, string> } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { ...options.headers };
  if (options.user !== null) {
    headers['x-dozor-org'] = (options.company ?? a).slug;
    headers[USER_HEADER] = (options.user ?? owner).userId;
  }
  if (method === 'POST' && options.user !== null) headers['idempotency-key'] = randomUUID();
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  let body: Answer['body'] = {};
  try {
    body = text === '' ? {} : (JSON.parse(text) as Answer['body']);
  } catch {
    body = {};
  }
  return { status: response.status, headers: response.headers, text, body };
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  engineer = await createPerson(db);
  viewer = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, owner);
  await addMember(db, a, engineer, 'engineer');
  await addMember(db, a, viewer, 'viewer');
  serviceId = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Service.create({ orgId, name: 'Internal API svc', type: 'http' }, { transaction })).id);
  const settings = { linkKeys: [randomBytes(32)], publicUrl: 'https://status.example.test', smtp: { host: '127.0.0.1', port: 1025, tlsMode: 'plain-loopback' as const, user: null, password: null, from: 'x@example.test' } };
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    clock: () => now,
    modules: [
      { name: 'status', module: statusModule(verifier) },
      { name: 'public', module: publicModule({ settings, mailer, limits: { address: { limit: 1000, windowMs: 60_000 }, email: { limit: 2, windowMs: 3_600_000 } } }) },
      { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] },
    ],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await db.close();
});

let pageId = '';
let componentId = '';

describe('status pages (editor)', () => {
  it('create: the page with its components, audited; an engineer may not set a domain; a viewer may not create', async () => {
    expect((await call('/api/v1/status-pages', { method: 'POST', user: viewer, body: { name: 'X', slug: 'viewer-page', components: [] } })).body.error?.code).toBe('forbidden');
    expect((await call('/api/v1/status-pages', { method: 'POST', user: engineer, body: { name: 'X', slug: 'eng-page', custom_domain: 'status.example.org', components: [] } })).body.error?.code).toBe('forbidden');
    const created = await call('/api/v1/status-pages', { method: 'POST', body: { name: 'Acme', slug, options: { subscriptions: true }, components: [{ name: 'API', service_ids: [serviceId] }] } });
    expect(created.status, created.text).toBe(201);
    expect(StatusPageAnswer.safeParse(created.body).success).toBe(true);
    pageId = String(created.body['id']);
    const components = created.body['components'] as { id: string; name: string }[];
    componentId = components[0]?.id ?? '';
    expect(created.body['domain_challenge']).toBeNull();
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectType: 'status_page', objectId: pageId }, transaction }));
    expect(audit).toBe(1);
  });

  it('slug taken across companies: 409 slug_taken on the field; unknown service: 422', async () => {
    const taken = await call('/api/v1/status-pages', { method: 'POST', company: b, body: { name: 'Other', slug, components: [] } });
    expect(taken.body.error).toMatchObject({ code: 'slug_taken', field: 'body.slug' });
    const unknown = await call('/api/v1/status-pages', { method: 'POST', body: { name: 'Y', slug: `y-${randomUUID().slice(0, 6)}`, components: [{ name: 'Z', service_ids: [randomUUID()] }] } });
    expect(unknown.body.error).toMatchObject({ code: 'validation_failed', field: 'body.components' });
  });

  it('a custom domain: the answer carries the TXT challenge at once; verify-domain looks it up, verified moves the page', async () => {
    const patched = await call(`/api/v1/status-pages/${pageId}`, { method: 'PATCH', body: { custom_domain: 'status.acme-test.com', components: [{ name: 'Web', service_ids: [] }, { name: 'API', service_ids: [serviceId] }] } });
    expect(patched.status, patched.text).toBe(200);
    expect(patched.body['domain_challenge']).toMatchObject({ type: 'TXT', name: '_dozor-verification.status.acme-test.com' });
    expect(String((patched.body['domain_challenge'] as { content: string }).content)).toMatch(/^dozor-verification=[A-Za-z0-9_-]{43}$/);
    // the component whose name stayed keeps its id (subscriptions name it)
    expect((patched.body['components'] as { id: string; name: string }[]).find((c) => c.name === 'API')?.id).toBe(componentId);
    verifier.next = 'not_found';
    const missing = await call(`/api/v1/status-pages/${pageId}/verify-domain`, { method: 'POST' });
    expect(missing.status, missing.text).toBe(200);
    expect(missing.body).toMatchObject({ verified: false, domain_verified_at: null });
    expect(verifier.seen.at(-1)).toMatchObject({ domain: 'status.acme-test.com', method: 'dns' });
    now = new Date(now.getTime() + 60_000);
    verifier.next = 'verified';
    const found = await call(`/api/v1/status-pages/${pageId}/verify-domain`, { method: 'POST' });
    expect(found.body).toMatchObject({ verified: true, domain_verified_at: now.toISOString() });
    const list = await call('/api/v1/status-pages', { user: viewer });
    expect(list.status).toBe(200);
    expect((list.body['items'] as { id: string; domain_verified_at: string | null }[]).find((p) => p.id === pageId)?.domain_verified_at).toBe(now.toISOString());
  });

  it('another company of the same domain: unverified, and a verified page of the first company blocks its confirmation', async () => {
    const other = await call('/api/v1/status-pages', { method: 'POST', company: b, body: { name: 'B', slug: `b-${randomUUID().slice(0, 6)}`, custom_domain: 'status.acme-test.com', components: [] } });
    expect(other.status, other.text).toBe(201);
    expect(other.body['domain_verified_at']).toBeNull();
    now = new Date(now.getTime() + 60_000);
    verifier.next = 'verified';
    const blocked = await call(`/api/v1/status-pages/${String(other.body['id'])}/verify-domain`, { method: 'POST', company: b });
    expect(blocked.body.error).toMatchObject({ code: 'conflict', field: 'body.custom_domain' });
  });

  it('preview: the components by id, days of 90', async () => {
    const preview = await call(`/api/v1/status-pages/${pageId}/preview`, { user: viewer });
    expect(preview.status, preview.text).toBe(200);
    const components = preview.body['components'] as Record<string, { state: string; days: string[] }>;
    expect(components[componentId]?.state).toBe('operational');
    expect(components[componentId]?.days).toHaveLength(90);
  });
});

describe('public status API', () => {
  it('both prefixes, CORS for any origin, 30 s cache; nothing internal in the answers', async () => {
    await db.tenant(a.orgId, ({ query, orgId }) =>
      query(`INSERT INTO status_updates (org_id, id, page_id, state, message) VALUES ($1, $2, $3, 'investigating', 'We are looking into it')`, [orgId, randomUUID(), pageId]),
    );
    for (const prefix of ['/public/v1', '/api/public/v1']) {
      const status = await call(`${prefix}/${slug}/status`, { user: null, headers: { origin: 'https://widget.example' } });
      expect(status.status, status.text).toBe(200);
      expect(PublicStatus.safeParse(status.body).success).toBe(true);
      expect(status.headers.get('access-control-allow-origin')).toBe('*');
      expect(status.headers.get('cache-control')).toBe('public, max-age=30');
      expect(status.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
      const components = await call(`${prefix}/${slug}/components`, { user: null });
      expect(PublicComponent.array().safeParse(components.body).success).toBe(true);
      for (const text of [status.text, components.text]) {
        expect(text).not.toContain(serviceId);
        expect(text).not.toContain(a.orgId);
        expect(text).not.toContain(pageId);
        expect(text).not.toContain('Internal API svc');
        expect(text).not.toContain(owner.email);
      }
    }
    const pre = await fetch(`${base}/public/v1/${slug}/subscribe`, { method: 'OPTIONS', headers: { origin: 'https://widget.example', 'access-control-request-method': 'POST' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-methods')).toContain('POST');
  });

  it('incidents (cached 30 s), badge, RSS', async () => {
    now = new Date(now.getTime() + 31_000);
    const incidents = await call(`/public/v1/${slug}/incidents`, { user: null });
    expect((incidents.body as unknown as { updates: { message: string }[] }[])[0]?.updates[0]?.message).toBe('We are looking into it');
    const badge = await call(`/public/v1/${slug}/badge.svg`, { user: null });
    expect(badge.headers.get('content-type')).toContain('image/svg+xml');
    expect(badge.text).toContain('operational');
    const rss = await call(`/api/public/v1/${slug}/feed.rss`, { user: null });
    expect(rss.status).toBe(200);
    expect(rss.headers.get('content-type')).toBe('application/rss+xml; charset=utf-8');
    expect(rss.text).toContain('We are looking into it');
    expect((await call('/public/v1/no-such-page/status', { user: null })).status).toBe(404);
    expect((await call('/public/v1/no-such-page/feed.rss', { user: null })).status).toBe(404);
  });

  it('subscribe: double opt-in by mail after the commit; confirm; unsubscribe; an old confirm link cannot subscribe again', async () => {
    const email = `Sub-${randomUUID().slice(0, 6)}@Example.com`;
    const asked = await call(`/public/v1/${slug}/subscribe`, { method: 'POST', user: null, body: { type: 'email', value: email, component_ids: [componentId] } });
    expect(asked.status, asked.text).toBe(202);
    expect(asked.body).toEqual({ accepted: true });
    const mail = mailer.sent.at(-1);
    expect(mail?.to).toBe(email.toLowerCase());
    const confirmToken = new URL(mail?.confirmUrl ?? 'https://x').searchParams.get('confirm') ?? '';
    const stopToken = new URL(mail?.unsubscribeUrl ?? 'https://x').searchParams.get('unsubscribe') ?? '';
    const row = async (): Promise<Record<string, unknown> | undefined> =>
      (await db.tenant(a.orgId, ({ query, orgId }) => query('SELECT confirmed_at, unsubscribed_at, component_ids FROM subscribers WHERE org_id = $1 AND value = $2', [orgId, email.toLowerCase()])))[0];
    expect((await row())?.['confirmed_at']).toBeNull();
    expect((await call(`/public/v1/${slug}/subscriptions/confirm`, { method: 'POST', user: null, body: { token: stopToken } })).body.error?.code).toBe('token_invalid');
    const confirmed = await call(`/public/v1/${slug}/subscriptions/confirm`, { method: 'POST', user: null, body: { token: confirmToken } });
    expect(confirmed.body).toEqual({ confirmed: true });
    expect((await row())?.['confirmed_at']).toBeInstanceOf(Date);
    // already confirmed: the same answer, no mail
    const count = mailer.sent.length;
    expect((await call(`/public/v1/${slug}/subscribe`, { method: 'POST', user: null, body: { type: 'email', value: email, component_ids: [] } })).status).toBe(202);
    expect(mailer.sent.length).toBe(count);
    now = new Date(now.getTime() + 2000);
    expect((await call(`/public/v1/${slug}/subscriptions/unsubscribe`, { method: 'POST', user: null, body: { token: stopToken } })).body).toEqual({ unsubscribed: true });
    expect((await row())?.['unsubscribed_at']).toBeInstanceOf(Date);
    expect((await call(`/public/v1/${slug}/subscriptions/confirm`, { method: 'POST', user: null, body: { token: confirmToken } })).body.error?.code).toBe('token_invalid');
    // the rate limit per address: the third request within the hour is refused
    const limited = await call(`/public/v1/${slug}/subscribe`, { method: 'POST', user: null, body: { type: 'email', value: email, component_ids: [] } });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).not.toBeNull();
  });

  it('subscribe refusals: an unknown component, telegram not yet, an expired confirm link', async () => {
    const email = `x-${randomUUID().slice(0, 6)}@example.com`;
    expect((await call(`/public/v1/${slug}/subscribe`, { method: 'POST', user: null, body: { type: 'email', value: email, component_ids: [randomUUID()] } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.component_ids' });
    expect((await call(`/public/v1/${slug}/subscribe`, { method: 'POST', user: null, body: { type: 'telegram', value: '@me', component_ids: [] } })).body.error?.code).toBe('unsupported');
    expect((await call(`/public/v1/${slug}/subscribe`, { method: 'POST', user: null, body: { type: 'email', value: email, component_ids: [] } })).status).toBe(202);
    const token = new URL(mailer.sent.at(-1)?.confirmUrl ?? 'https://x').searchParams.get('confirm') ?? '';
    now = new Date(now.getTime() + 7 * 86_400_000);
    expect((await call(`/public/v1/${slug}/subscriptions/confirm`, { method: 'POST', user: null, body: { token } })).body.error?.code).toBe('token_expired');
  });
});
