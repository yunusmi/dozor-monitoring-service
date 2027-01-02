// The status page editor and the public status API over HTTP against the real database of a slot. The domain look-up is a stand-in
// (no network), the mailer a recorder.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { PublicComponent, PublicStatus } from '@dozor/contracts/public';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_PACKAGE, url } from '../../../test/slots.ts';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import { type ApiDatabase, type AuthRequest, type Authenticator, type Principal } from '../../app/index.ts';
import { ProbeSlots } from '../../app/probe-steps.ts';
import { createLogger } from '../../app/logger.ts';
import { uuidv7 } from '@dozor/database/client';
import { VERIFY_CAPS } from '../domains/policy.ts';
import type { DomainVerifier, VerifyOutcome, VerifyRequest } from '../domains/verifier.ts';
import type { AnySubscriptionMail, ManageSubscriptionMail, SubscriptionMail, SubscriptionMailer } from '../public/mail.ts';
import { readLinkV2 } from '../public/links.ts';
import { publicModule } from '../public/module.ts';
import { PreviewFeed, StatusPageView } from '@dozor/contracts/status-pages';
import { statusModule } from './module.ts';
import { publishStatusUpdate, statusUpdatePayload } from './updates.ts';
import { readStatusMessage } from '../../../../worker/src/notifier/status/payload.ts';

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
  /** A look-up of a name in here waits for its latch (a slow DNS server). */
  readonly latches = new Map<string, Promise<void>>();
  async verify(request: VerifyRequest): Promise<VerifyOutcome> {
    this.seen.push(request);
    await this.latches.get(request.domain);
    return this.next;
  }
}

class Recorder implements SubscriptionMailer {
  readonly sent: SubscriptionMail[] = [];
  readonly manage: ManageSubscriptionMail[] = [];
  send(mail: AnySubscriptionMail): void {
    if (mail.kind === 'manage') this.manage.push(mail);
    else this.sent.push(mail);
  }
}

interface PgClient {
  connect: () => Promise<void>;
  query: (sql: string) => Promise<{ rows: { n?: number }[] }>;
  end: () => Promise<void>;
}

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string } };
}

let db: ApiDatabase;
let app: INestApplication;
const probes = new ProbeSlots();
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
const settingsKeys = [randomBytes(32)];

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
  const settings = { linkKeys: settingsKeys, publicUrl: 'https://status.example.test', smtp: { host: '127.0.0.1', port: 1025, tlsMode: 'plain-loopback' as const, user: null, password: null, from: 'x@example.test' } };
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    clock: () => now,
    probes,
    modules: [
      { name: 'status', module: statusModule(verifier, undefined, undefined, undefined, 'https://pages.example') },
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
    expect(StatusPageView.safeParse(created.body).success).toBe(true);
    expect(created.body['public_url']).toBe(`https://pages.example/${slug}`);
    pageId = String(created.body['id']);
    const components = created.body['components'] as { id: string; name: string }[];
    componentId = components[0]?.id ?? '';
    expect(created.body['domain_challenge']).toBeNull();
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectType: 'status_page', objectId: pageId }, transaction }));
    expect(audit).toBe(1);
  });

  it('checks availability across companies without identifying the owner', async () => {
    const url = '/api/v1/status-pages/availability?slug=';
    expect((await call(url + slug, { user: viewer })).status).toBe(403);
    expect((await call(url + 'bad_slug', { user: engineer })).status).toBe(400);
    expect((await call(url + slug, { company: b })).body).toEqual({ available: false });
    expect((await call(url + 'new-' + slug, { user: engineer })).body).toEqual({ available: true });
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
    expect(list.body['items']).toContainEqual(expect.objectContaining({ id: pageId, public_url: 'https://status.acme-test.com' }));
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
    expect(PreviewFeed.safeParse(preview.body).success).toBe(true);
  });

  it('T-269 ComponentInput.id: a named id is kept through a rename and a reorder; a foreign or repeated id is 400 validation_failed on its entry, nothing written', async () => {
    const created = await call('/api/v1/status-pages', { method: 'POST', body: { name: 'Ids', slug: `ids-${randomUUID().slice(0, 6)}`, components: [{ name: 'One', service_ids: [] }, { name: 'Two', service_ids: [] }] } });
    expect(created.status, created.text).toBe(201);
    const id = String(created.body['id']);
    const [one, two] = created.body['components'] as { id: string; name: string }[];
    if (one === undefined || two === undefined) throw new Error('two components were created');
    const renamed = await call(`/api/v1/status-pages/${id}`, {
      method: 'PATCH',
      body: { components: [{ id: two.id.toUpperCase(), name: 'Second', service_ids: [] }, { id: one.id, name: 'First', service_ids: [] }, { name: 'One', service_ids: [] }] },
    });
    expect(renamed.status, renamed.text).toBe(200);
    const after = renamed.body['components'] as { id: string; name: string; position: number }[];
    expect(after.map((c) => [c.name, c.position])).toEqual([['Second', 0], ['First', 1], ['One', 2]]);
    expect(after[0]?.id).toBe(two.id);
    expect(after[1]?.id).toBe(one.id);
    // a new entry called like the old name of `one` does not take its id
    expect([one.id, two.id]).not.toContain(after[2]?.id);
    const foreign = await call(`/api/v1/status-pages/${id}`, { method: 'PATCH', body: { name: 'Changed', components: [{ id: componentId, name: 'Stolen', service_ids: [] }] } });
    expect(foreign.status, foreign.text).toBe(400);
    expect(foreign.body.error).toMatchObject({ code: 'validation_failed', field: 'body.components.0.id' });
    const twice = await call(`/api/v1/status-pages/${id}`, { method: 'PATCH', body: { components: [{ id: one.id, name: 'A', service_ids: [] }, { id: one.id, name: 'B', service_ids: [] }] } });
    expect(twice.body.error).toMatchObject({ code: 'validation_failed', field: 'body.components.1.id' });
    const list = await call('/api/v1/status-pages', { user: viewer });
    const stored = (list.body['items'] as { id: string; name: string; components: { id: string; name: string }[] }[]).find((p) => p.id === id);
    expect(stored?.name).toBe('Ids');
    expect(stored?.components.map((c) => c.id)).toEqual(after.map((c) => c.id));
    const fresh = await call('/api/v1/status-pages', { method: 'POST', body: { name: 'New', slug: `new-${randomUUID().slice(0, 6)}`, components: [{ id: one.id, name: 'One', service_ids: [] }] } });
    expect(fresh.body.error).toMatchObject({ code: 'validation_failed', field: 'body.components.0.id' });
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
    // T-435: CORS for reads only. A preflight for POST gets no CORS header (the browser never sends the subscribe request); one for
    // GET gets GET and HEAD; a POST answer carries no allow-origin.
    const pre = await fetch(`${base}/public/v1/${slug}/subscribe`, { method: 'OPTIONS', headers: { origin: 'https://widget.example', 'access-control-request-method': 'POST' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBeNull();
    expect(pre.headers.get('access-control-allow-methods')).toBeNull();
    const read = await fetch(`${base}/public/v1/${slug}/status`, { method: 'OPTIONS', headers: { origin: 'https://widget.example', 'access-control-request-method': 'GET' } });
    expect(read.status).toBe(204);
    expect(read.headers.get('access-control-allow-origin')).toBe('*');
    expect(read.headers.get('access-control-allow-methods')).toBe('GET, HEAD');
    const posted = await fetch(`${base}/public/v1/${slug}/subscribe`, { method: 'POST', headers: { origin: 'https://widget.example', 'content-type': 'application/json' }, body: '{}' });
    expect(posted.status).toBeGreaterThanOrEqual(400);
    expect(posted.headers.get('access-control-allow-origin')).toBeNull();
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
    // T-269: the feed is a controller route; HEAD answers the headers without a body, the cache and CORS of the edge stay
    const head = await fetch(`${base}/public/v1/${slug}/feed.rss`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('application/rss+xml; charset=utf-8');
    expect(head.headers.get('cache-control')).toBe('public, max-age=30');
    expect(head.headers.get('access-control-allow-origin')).toBe('*');
    expect(await head.text()).toBe('');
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
    // already confirmed (T-271): the same answer, no confirmation link, the manage mail with a working unsubscribe link; the choice stays
    const count = mailer.sent.length;
    const again = await call(`/public/v1/${slug}/subscribe`, { method: 'POST', user: null, body: { type: 'email', value: email, component_ids: [] } });
    expect(again.status).toBe(asked.status);
    expect(again.text).toBe(asked.text);
    expect(mailer.sent.length).toBe(count);
    const manage = mailer.manage.at(-1);
    expect(manage?.to).toBe(email.toLowerCase());
    expect(manage?.pageUrl).toBe(`https://status.example.test/${slug}`);
    const manageToken = new URL(manage?.unsubscribeUrl ?? 'https://x').searchParams.get('unsubscribe');
    // T-270: the lasting link of the subscriber: the same token as in the confirmation mail, naming the company and the page
    expect(manageToken).toBe(stopToken);
    expect(readLinkV2(manageToken, 'unsubscribe')).toMatchObject({ orgId: a.orgId, pageId: pageId });
    expect((await row())?.['component_ids']).toEqual([componentId]);
    now = new Date(now.getTime() + 2000);
    expect((await call(`/public/v1/${slug}/subscriptions/unsubscribe`, { method: 'POST', user: null, body: { token: stopToken } })).body).toEqual({ unsubscribed: true });
    expect((await row())?.['unsubscribed_at']).toBeInstanceOf(Date);
    expect((await call(`/public/v1/${slug}/subscriptions/confirm`, { method: 'POST', user: null, body: { token: confirmToken } })).body.error?.code).toBe('token_invalid');
    // the limit per email address (SUBSCRIBE_LIMITS.email, 2 per hour here): the third subscription of this address is refused
    const limited = await call(`/public/v1/${slug}/subscribe`, { method: 'POST', user: null, body: { type: 'email', value: email, component_ids: [] } });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).not.toBeNull();
  });

  it('subscribe refusals: an unknown component, telegram without the shared bot, an expired confirm link', async () => {
    const email = `x-${randomUUID().slice(0, 6)}@example.com`;
    expect((await call(`/public/v1/${slug}/subscribe`, { method: 'POST', user: null, body: { type: 'email', value: email, component_ids: [randomUUID()] } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.component_ids' });
    // T-381: telegram is supported, but this module has no shared bot (TELEGRAM_BOT_USERNAME and its secret): 503, nothing written
    const telegram = await call(`/public/v1/${slug}/subscribe`, { method: 'POST', user: null, body: { type: 'telegram', value: '@me', component_ids: [] } });
    expect(telegram.status).toBe(503);
    expect(telegram.body.error?.code).toBe('unavailable');
    expect((await call(`/public/v1/${slug}/subscribe`, { method: 'POST', user: null, body: { type: 'email', value: email, component_ids: [] } })).status).toBe(202);
    const token = new URL(mailer.sent.at(-1)?.confirmUrl ?? 'https://x').searchParams.get('confirm') ?? '';
    now = new Date(now.getTime() + 7 * 86_400_000);
    expect((await call(`/public/v1/${slug}/subscriptions/confirm`, { method: 'POST', user: null, body: { token } })).body.error?.code).toBe('token_expired');
  });
});

describe('review round 1: leak paths with real rows', () => {
  it('staging incidents and results never reach a page (production results do); no internal id or text in any public answer', async () => {
    const stagingId = uuidv7();
    const svc = uuidv7();
    const checkId = uuidv7();
    const prodIncident = uuidv7();
    const stagingIncident = uuidv7();
    const updateId = uuidv7();
    const internalTitle = 'GET https://db-internal.acme.local/health 502';
    const leakSlug = `leak-${randomUUID().slice(0, 6)}`;
    const snapshot = JSON.stringify({ policyId: 'p', version: 1, repeatTimes: 0, levels: [] });
    await db.tenant(a.orgId, async ({ models, transaction, orgId, query }) => {
      await models.Environment.create({ orgId, id: stagingId, name: 'Staging', key: 'staging', oncallEnabled: false }, { transaction });
      await models.Service.create({ orgId, id: svc, name: 'Leaky svc', type: 'http' }, { transaction });
      await models.Check.create({ orgId, id: checkId, serviceId: svc, kind: 'http', config: { url: 'https://db-internal.acme.local/health' }, runFrom: ['fra'] }, { transaction });
      const incident = `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at, resolved_at, escalation_policy_snapshot)
         VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'critical', $6, $7, $8, $9, $10::jsonb)`;
      // staging: open and critical; production: resolved, with an update published for it
      await query(incident, [orgId, stagingIncident, stagingId, checkId, svc, 'triggered', internalTitle, new Date(now.getTime() - 3_600_000), null, snapshot]);
      await query(incident, [orgId, prodIncident, a.envId, checkId, svc, 'resolved', internalTitle, new Date(now.getTime() - 7_200_000), new Date(now.getTime() - 3_600_000), snapshot]);
      const times = Array.from({ length: 20 }, (_, i) => new Date(now.getTime() - 2 * 3_600_000 + i * 1000));
      await query(
        `INSERT INTO check_results_of_org (time, org_id, check_id, env_id, location, outcome, latency_ms) SELECT t, $1, $2, $3, 'fra', 'fail', 100 FROM unnest($4::timestamptz[]) AS t`,
        [orgId, checkId, stagingId, times],
      );
      await query(
        `INSERT INTO check_results_of_org (time, org_id, check_id, env_id, location, outcome, latency_ms) SELECT t, $1, $2, $3, 'fra', 'ok', 100 FROM unnest($4::timestamptz[]) AS t`,
        [orgId, checkId, a.envId, times],
      );
    });
    const created = await call('/api/v1/status-pages', { method: 'POST', body: { name: 'Leak test', slug: leakSlug, components: [{ name: 'Edge', service_ids: [svc] }] } });
    expect(created.status, created.text).toBe(201);
    const leakPage = String(created.body['id']);
    await db.tenant(a.orgId, ({ query, orgId }) =>
      query(`INSERT INTO status_updates (org_id, id, page_id, incident_id, state, message) VALUES ($1, $2, $3, $4, 'resolved', 'All good again')`, [orgId, updateId, leakPage, prodIncident]),
    );
    const status = await call(`/public/v1/${leakSlug}/status`, { user: null });
    expect(status.body['state']).toBe('operational');
    const components = await call(`/public/v1/${leakSlug}/components`, { user: null });
    const edge = (components.body as unknown as { state: string; uptime_90d: number | null }[])[0];
    // the staging incident is open and critical, the staging results all failed: neither belongs to the page (production: all ok)
    expect(edge?.state).toBe('operational');
    expect(edge?.uptime_90d).toBe(100);
    const incidents = await call(`/public/v1/${leakSlug}/incidents`, { user: null });
    expect((incidents.body as unknown as { title: string }[])[0]?.title).toBe('Edge');
    const rss = await call(`/public/v1/${leakSlug}/feed.rss`, { user: null });
    expect(rss.text).toContain('All good again');
    const badge = await call(`/public/v1/${leakSlug}/badge.svg`, { user: null });
    for (const answer of [status, components, incidents, rss, badge]) {
      expect(answer.status).toBe(200);
      for (const secret of [prodIncident, stagingIncident, updateId, internalTitle, 'db-internal', a.orgId, leakPage, svc, checkId, stagingId, a.envId]) {
        expect(answer.text, secret).not.toContain(secret);
      }
    }
  });

  it('the API itself keeps its CORS rules: no allow-origin, same-origin resource policy', async () => {
    const list = await call('/api/v1/status-pages', { headers: { origin: 'https://widget.example' } });
    expect(list.status).toBe(200);
    expect(list.headers.get('access-control-allow-origin')).toBeNull();
    expect(list.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(list.headers.get('cache-control')).not.toBe('public, max-age=30');
  });

  it('the edge address window refuses POSTs above it (a small window of its own)', async () => {
    const tiny = await createApi({
      database: db,
      keyring: parseKeyring(KEY),
      logger: createLogger(() => undefined),
      clock: () => now,
      modules: [{ name: 'public', module: publicModule({ settings: { linkKeys: null, publicUrl: null, smtp: null }, mailer, limits: { address: { limit: 2, windowMs: 60_000 }, email: { limit: 100, windowMs: 60_000 } } }) }],
    });
    await tiny.listen(0, '127.0.0.1');
    const url = (await tiny.getUrl()).replace('[::1]', '127.0.0.1');
    try {
      const post = () => fetch(`${url}/public/v1/${slug}/subscriptions/unsubscribe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'x' }) });
      // the first two pass the edge (what the route answers then is not the point here)
      expect((await post()).status).not.toBe(429);
      expect((await post()).status).not.toBe(429);
      const third = await post();
      expect(third.status).toBe(429);
      expect(third.headers.get('retry-after')).not.toBeNull();
    } finally {
      await tiny.close();
    }
  });
});

// T-291: the DNS look-up of verify-domain runs with no transaction, connection or row lock held (steps of app/probe-steps.ts, as T-202).
describe('verify-domain outside the transaction (T-291)', () => {
  const until = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 250 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(condition()).toBe(true);
  };

  /** Polls (own connection: the tenant client refuses this statement) until a backend waits for a lock, bounded. */
  const lockWaiting = async (): Promise<void> => {
    const { Client } = createRequire(`${DATABASE_PACKAGE}package.json`)('pg') as { Client: new (options: { connectionString: string }) => PgClient };
    const client = new Client({ connectionString: url('dozor_app') });
    await client.connect();
    try {
      const until = Date.now() + 15_000;
      for (;;) {
        const { rows } = await client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'");
        if ((rows[0]?.n ?? 0) > 0) return;
        if (Date.now() > until) throw new Error('the request never waited for a lock');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      await client.end();
    }
  };

  async function pageWith(domain: string): Promise<{ id: string; rowId: string }> {
    const created = await call('/api/v1/status-pages', { method: 'POST', body: { name: 'Slow DNS', slug: `slow-${randomUUID().slice(0, 8)}`, custom_domain: domain, components: [] } });
    expect(created.status, created.text).toBe(201);
    const rowId = await db.tenant(a.orgId, async ({ models, transaction }) => (await models.DomainVerification.findOne({ where: { domain }, transaction }))?.id ?? '');
    return { id: String(created.body['id']), rowId };
  }

  function latch(domain: string): () => void {
    let open: () => void = () => undefined;
    verifier.latches.set(domain, new Promise<void>((resolve) => (open = resolve)));
    return () => {
      open();
      verifier.latches.delete(domain);
    };
  }

  const actions = (objectType: string, objectId: string): Promise<string[]> =>
    db.tenant(a.orgId, async ({ models, transaction }) =>
      (await models.AuditLog.findAll({ where: { objectType, objectId }, order: [['at', 'ASC'], ['id', 'ASC']], transaction })).map((row) => row.action),
    );

  it('holds no lock meanwhile: the page and its domain row change while the look-up waits; the outcome is written after', async () => {
    const domain = 'slow-ok.acme-test.com';
    const { id, rowId } = await pageWith(domain);
    now = new Date(now.getTime() + 60_000);
    verifier.next = 'verified';
    const open = latch(domain);
    const look = call(`/api/v1/status-pages/${id}/verify-domain`, { method: 'POST' });
    await until(() => verifier.seen.some((request) => request.domain === domain));
    // Each of these would wait for a lock held across the look-up (NOWAIT turns a wait into a failure, not a hang).
    await db.tenant(a.orgId, async ({ query, orgId }) => {
      await query('SELECT id FROM status_pages WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE NOWAIT', [orgId, id]);
      await query('SELECT id FROM domain_verifications WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE NOWAIT', [orgId, rowId]);
      await query('UPDATE status_pages SET name = $3 WHERE org_id = $1 AND id = $2', [orgId, id, 'Renamed meanwhile']);
    });
    open();
    const answer = await look;
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ verified: true, domain_verified_at: now.toISOString() });
    expect(await actions('domain', rowId)).toEqual(['statusPages.create', 'statusPages.verifyDomain', 'statusPages.verifyDomain.outcome']);
    expect(await actions('status_page', id)).toEqual(['statusPages.create', 'statusPages.verifyDomain']);
    expect(probes.running(VERIFY_CAPS.name)).toBe(0);
  });

  it('the page names another domain meanwhile: 409, nothing written, the cooldown stamp stays', async () => {
    const domain = 'slow-moved.acme-test.com';
    const { id, rowId } = await pageWith(domain);
    now = new Date(now.getTime() + 60_000);
    verifier.next = 'verified';
    const open = latch(domain);
    const look = call(`/api/v1/status-pages/${id}/verify-domain`, { method: 'POST' });
    await until(() => verifier.seen.some((request) => request.domain === domain));
    const patched = await call(`/api/v1/status-pages/${id}`, { method: 'PATCH', body: { custom_domain: 'slow-moved-2.acme-test.com' } });
    expect(patched.status, patched.text).toBe(200);
    open();
    const answer = await look;
    expect(answer.status).toBe(409);
    expect(answer.body.error?.code).toBe('conflict');
    expect(await actions('domain', rowId)).toEqual(['statusPages.create', 'statusPages.verifyDomain']);
    const row = await db.tenant(a.orgId, async ({ models, transaction }) => models.DomainVerification.findOne({ where: { id: rowId }, transaction }));
    expect(row?.verifiedAt).toBeNull();
    expect(row?.lastCheckedAt?.getTime()).toBe(now.getTime());
  });

  it('the page is deleted meanwhile: 404; the domain row is deleted meanwhile: 404; nothing is written', async () => {
    const gone = await pageWith('slow-gone.acme-test.com');
    const noRow = await pageWith('slow-norow.acme-test.com');
    now = new Date(now.getTime() + 60_000);
    verifier.next = 'verified';
    const openGone = latch('slow-gone.acme-test.com');
    const lookGone = call(`/api/v1/status-pages/${gone.id}/verify-domain`, { method: 'POST' });
    await until(() => verifier.seen.some((request) => request.domain === 'slow-gone.acme-test.com'));
    await db.tenant(a.orgId, async ({ query, orgId }) => {
      await query('SELECT id FROM status_pages WHERE org_id = $1 AND id = $2 FOR UPDATE NOWAIT', [orgId, gone.id]);
      await query('DELETE FROM status_components WHERE org_id = $1 AND page_id = $2', [orgId, gone.id]);
      await query('DELETE FROM status_pages WHERE org_id = $1 AND id = $2', [orgId, gone.id]);
    });
    openGone();
    const first = await lookGone;
    expect(first.status).toBe(404);
    expect(first.text).toContain('status page');
    expect(await db.tenant(a.orgId, async ({ models, transaction }) => (await models.DomainVerification.findOne({ where: { id: gone.rowId }, transaction }))?.verifiedAt)).toBeNull();
    now = new Date(now.getTime() + 60_000);
    const openRow = latch('slow-norow.acme-test.com');
    const lookRow = call(`/api/v1/status-pages/${noRow.id}/verify-domain`, { method: 'POST' });
    await until(() => verifier.seen.some((request) => request.domain === 'slow-norow.acme-test.com'));
    await db.tenant(a.orgId, async ({ query, orgId }) => {
      await query('SELECT id FROM domain_verifications WHERE org_id = $1 AND id = $2 FOR UPDATE NOWAIT', [orgId, noRow.rowId]);
      await query('DELETE FROM domain_verifications WHERE org_id = $1 AND id = $2', [orgId, noRow.rowId]);
    });
    openRow();
    const second = await lookRow;
    expect(second.status).toBe(404);
    expect(second.text).toContain('domain');
    expect(await actions('status_page', noRow.id)).toEqual(['statusPages.create']);
  });

  it('the row is stamped again during the look-up: 409, nothing written', async () => {
    const domain = 'slow-restamped.acme-test.com';
    const { id, rowId } = await pageWith(domain);
    now = new Date(now.getTime() + 60_000);
    verifier.next = 'verified';
    const open = latch(domain);
    const look = call(`/api/v1/status-pages/${id}/verify-domain`, { method: 'POST' });
    await until(() => verifier.seen.some((request) => request.domain === domain));
    await db.tenant(a.orgId, ({ query, orgId }) => query('UPDATE domain_verifications SET last_checked_at = $3 WHERE org_id = $1 AND id = $2', [orgId, rowId, new Date(now.getTime() + 1000)]));
    open();
    const answer = await look;
    expect(answer.status).toBe(409);
    expect(answer.body.error?.code).toBe('conflict');
    expect(await actions('domain', rowId)).toEqual(['statusPages.create', 'statusPages.verifyDomain']);
    const row = await db.tenant(a.orgId, async ({ models, transaction }) => models.DomainVerification.findOne({ where: { id: rowId }, transaction }));
    expect(row?.verifiedAt).toBeNull();
    expect(probes.running(VERIFY_CAPS.name)).toBe(0);
  });

  it('a stamp committed while the request waits for the row lock is seen: 429 for the cooldown, no look-up', async () => {
    const domain = 'slow-locked.acme-test.com';
    const { id, rowId } = await pageWith(domain);
    now = new Date(now.getTime() + 60_000);
    const seenBefore = verifier.seen.length;
    let look: Promise<Answer> = Promise.resolve({ status: 0, headers: new Headers(), text: '', body: {} });
    await db.tenant(a.orgId, async ({ query, orgId }) => {
      await query('SELECT id FROM domain_verifications WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE NOWAIT', [orgId, rowId]);
      look = call(`/api/v1/status-pages/${id}/verify-domain`, { method: 'POST' });
      // The request reads the page, then waits for the row held here.
      await lockWaiting();
      await query('UPDATE domain_verifications SET last_checked_at = $3 WHERE org_id = $1 AND id = $2', [orgId, rowId, now]);
    });
    const answer = await look;
    expect(answer.status, answer.text).toBe(429);
    expect(answer.body.error?.code).toBe('rate_limited');
    expect(verifier.seen.length).toBe(seenBefore);
    expect(probes.running(VERIFY_CAPS.name)).toBe(0);
  });

  it('the domain row is deleted between the unlocked read and the lock: 409, not 500, nothing written', async () => {
    const domain = 'slow-raced.acme-test.com';
    const { id, rowId } = await pageWith(domain);
    now = new Date(now.getTime() + 60_000);
    const seenBefore = verifier.seen.length;
    let look: Promise<Answer> = Promise.resolve({ status: 0, headers: new Headers(), text: '', body: {} });
    await db.tenant(a.orgId, async ({ query, orgId }) => {
      await query('SELECT id FROM domain_verifications WHERE org_id = $1 AND id = $2 FOR UPDATE NOWAIT', [orgId, rowId]);
      look = call(`/api/v1/status-pages/${id}/verify-domain`, { method: 'POST' });
      // The request has found the row without a lock and now waits for the lock held here; the row goes before it is granted.
      await lockWaiting();
      await query('DELETE FROM domain_verifications WHERE org_id = $1 AND id = $2', [orgId, rowId]);
    });
    const answer = await look;
    expect(answer.status, answer.text).toBe(409);
    expect(answer.body.error?.code).toBe('conflict');
    expect(verifier.seen.length).toBe(seenBefore);
    expect(await actions('status_page', id)).toEqual(['statusPages.create']);
    expect(probes.running(VERIFY_CAPS.name)).toBe(0);
  });
});

describe('publishing an update (T-271)', () => {
  it('the update and its status_email row in one transaction, read by the worker as it is written; a rollback leaves neither', async () => {
    const published = await db.tenant(a.orgId, (tenant) => publishStatusUpdate(tenant, { pageId, incidentId: null, state: 'monitoring', message: 'Watching' }));
    const rows = await db.tenant(a.orgId, ({ query, orgId }) => query("SELECT payload FROM outbox WHERE org_id = $1 AND kind = 'status_email' AND payload->>'updateId' = $2", [orgId, published.id]));
    expect(rows).toHaveLength(1);
    expect(readStatusMessage(rows[0]?.['payload'])).toEqual({ kind: 'status_update', payload: statusUpdatePayload(pageId, published.id) });
    const failed = await db
      .tenant(a.orgId, async (tenant) => {
        await publishStatusUpdate(tenant, { pageId, incidentId: null, state: 'resolved', message: 'rolled back' });
        throw new Error('rollback');
      })
      .catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);
    const left = await db.tenant(a.orgId, ({ query, orgId }) => query("SELECT count(*)::int AS n FROM status_updates WHERE org_id = $1 AND message = 'rolled back'", [orgId]));
    expect(left[0]?.['n']).toBe(0);
    // another company's page is refused by the foreign key (no row of either kind)
    await expect(db.tenant(b.orgId, (tenant) => publishStatusUpdate(tenant, { pageId, incidentId: null, state: 'resolved', message: 'x' }))).rejects.toThrow();
  });
});

describe('domain look-up of the same process after an edit (T-309)', () => {
  const lookUp = (host: string): Promise<Answer> => call(`/public/v1/domains/${host}`, { user: null });

  /** A page of company a with `domain` confirmed through verify-domain (a look that finds the proof). */
  async function verifiedPage(domain: string): Promise<{ id: string; slug: string }> {
    const pageSlug = `dom-${randomUUID().slice(0, 8)}`;
    const created = await call('/api/v1/status-pages', { method: 'POST', body: { name: 'Domain cache', slug: pageSlug, custom_domain: domain, components: [] } });
    expect(created.status, created.text).toBe(201);
    const id = String(created.body['id']);
    now = new Date(now.getTime() + 60_000);
    verifier.next = 'verified';
    const found = await call(`/api/v1/status-pages/${id}/verify-domain`, { method: 'POST' });
    expect(found.body, found.text).toMatchObject({ verified: true });
    return { id, slug: pageSlug };
  }

  /** Renames the page in the database behind the API's back: a cached look-up still names the old slug, a fresh read the new one. */
  const renameBehind = (id: string, to: string): Promise<unknown> =>
    db.tenant(a.orgId, ({ query, orgId }) => query('UPDATE status_pages SET slug = $3 WHERE org_id = $1 AND id = $2', [orgId, id, to]));

  /**
   * The domain row loses its confirmation while the page keeps it (as a look of the domains screen leaves them): the next
   * verify-domain of the page is no longer answered at once as covered, its look reaches step 3.
   */
  const unconfirmRow = (domain: string): Promise<unknown> =>
    db.tenant(a.orgId, ({ query, orgId }) => query('UPDATE domain_verifications SET verified_at = NULL WHERE org_id = $1 AND domain = $2', [orgId, domain]));

  it('a slug change, a domain change and a removal are seen on the next look-up; a rolled-back edit drops nothing', async () => {
    const tag = randomUUID().slice(0, 8);
    const first = `cache-a-${tag}.acme-test.com`;
    const second = `cache-b-${tag}.acme-test.com`;
    const taken = `dom-taken-${tag}`;
    expect((await call('/api/v1/status-pages', { method: 'POST', body: { name: 'Taken', slug: taken, components: [] } })).status).toBe(201);
    const page = await verifiedPage(first);
    expect((await lookUp(first)).body).toEqual({ page: page.slug });
    // The answer is cached: a change the API did not make is not seen within the 30 s (the clock stands still from here).
    const behind = `${page.slug}-x`;
    await renameBehind(page.id, behind);
    expect((await lookUp(first)).body).toEqual({ page: page.slug });

    // A refused edit rolls back: nothing is dropped, the cached answer stays.
    const refused = await call(`/api/v1/status-pages/${page.id}`, { method: 'PATCH', body: { slug: taken, name: 'Refused' } });
    expect(refused.body.error?.code).toBe('slug_taken');
    expect((await lookUp(first)).body).toEqual({ page: page.slug });

    // An edit of the name alone drops the domain too: the next look-up reads the row as it is now.
    const renamed = await call(`/api/v1/status-pages/${page.id}`, { method: 'PATCH', body: { name: 'Renamed' } });
    expect(renamed.status, renamed.text).toBe(200);
    expect((await lookUp(first)).body).toEqual({ page: behind });

    // A new slug through the API: seen at once.
    const nextSlug = `${page.slug}-y`;
    const moved = await call(`/api/v1/status-pages/${page.id}`, { method: 'PATCH', body: { slug: nextSlug } });
    expect(moved.status, moved.text).toBe(200);
    expect((await lookUp(first)).body).toEqual({ page: nextSlug });

    // Another domain: the old name is 404 at once, the new one is unproven (404).
    const changed = await call(`/api/v1/status-pages/${page.id}`, { method: 'PATCH', body: { custom_domain: second } });
    expect(changed.status, changed.text).toBe(200);
    expect(changed.body['domain_verified_at']).toBeNull();
    expect((await lookUp(first)).status).toBe(404);
    expect((await lookUp(second)).status).toBe(404);

    // The domain removed from a confirmed page: 404 at once.
    const third = `cache-c-${tag}.acme-test.com`;
    const other = await verifiedPage(third);
    expect((await lookUp(third)).body).toEqual({ page: other.slug });
    const removed = await call(`/api/v1/status-pages/${other.id}`, { method: 'PATCH', body: { custom_domain: null } });
    expect(removed.status, removed.text).toBe(200);
    expect((await lookUp(third)).status).toBe(404);
  });

  it('a look that finds the proof gone (step 3) is 404 on the next look-up; a look that changes nothing keeps the answer cached', async () => {
    const domain = `cache-gone-${randomUUID().slice(0, 8)}.acme-test.com`;
    const page = await verifiedPage(domain);
    await unconfirmRow(domain);
    now = new Date(now.getTime() + 60_000);
    expect((await lookUp(domain)).body).toEqual({ page: page.slug });
    const behind = `${page.slug}-x`;
    await renameBehind(page.id, behind);

    // Unreachable: the page keeps its proof, nothing is dropped (the cached slug stays).
    verifier.next = 'unreachable';
    const unsure = await call(`/api/v1/status-pages/${page.id}/verify-domain`, { method: 'POST' });
    expect(unsure.body, unsure.text).toMatchObject({ verified: true });
    expect((await lookUp(domain)).body).toEqual({ page: page.slug });

    // The proof is gone (revoke): 404 at once, not after 30 s. The cooldown of the name needs a later look.
    now = new Date(now.getTime() + 30_000);
    expect((await lookUp(domain)).body).toEqual({ page: behind });
    verifier.next = 'not_found';
    const gone = await call(`/api/v1/status-pages/${page.id}/verify-domain`, { method: 'POST' });
    expect(gone.body, gone.text).toMatchObject({ verified: false, domain_verified_at: null });
    expect((await lookUp(domain)).status).toBe(404);
  });

  it('a step 3 that is refused (the row was looked at again meanwhile: 409) drops nothing', async () => {
    const domain = `cache-race-${randomUUID().slice(0, 8)}.acme-test.com`;
    const page = await verifiedPage(domain);
    await unconfirmRow(domain);
    now = new Date(now.getTime() + 60_000);
    expect((await lookUp(domain)).body).toEqual({ page: page.slug });
    await renameBehind(page.id, `${page.slug}-x`);
    verifier.next = 'not_found';
    let open: () => void = () => undefined;
    verifier.latches.set(domain, new Promise<void>((resolve) => (open = resolve)));
    const looks = verifier.seen.length;
    const look = call(`/api/v1/status-pages/${page.id}/verify-domain`, { method: 'POST' });
    for (let i = 0; i < 250 && verifier.seen.length === looks; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(verifier.seen.at(-1)?.domain).toBe(domain);
    // Another stamp on the row while the look-up waits: step 3 finds it and refuses (409), its transaction rolls back.
    await db.tenant(a.orgId, ({ query, orgId }) =>
      query('UPDATE domain_verifications SET last_checked_at = $3 WHERE org_id = $1 AND domain = $2', [orgId, domain, new Date(now.getTime() + 1)]),
    );
    open();
    verifier.latches.delete(domain);
    const answer = await look;
    expect(answer.status, answer.text).toBe(409);
    expect((await lookUp(domain)).body).toEqual({ page: page.slug });
  });
});
