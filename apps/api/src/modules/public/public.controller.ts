// The public status API: state, components, incidents, badge, RSS feed, subscriptions (double opt-in by mail, confirm, unsubscribe). No token,
// no cookie; one controller per prefix of PUBLIC_API_PREFIXES (Q-68). Reads come from the 30 s snapshot (pages.ts). Writes run in the
// one request-owned tenant scope (`ctx.scopes.tenant`), after the page was found by its slug.
import { createHash } from 'node:crypto';
import { Controller, Inject, type Type } from '@nestjs/common';
import { MAX_URL_LENGTH } from '@dozor/contracts/common';
import { isPlainAddress } from '@dozor/mailer/mailer';
import { uuidv7 } from '@dozor/database/client';
import type { TenantScope } from '@dozor/database/client';
import { ApiError, type ApiModels, CLOCK, type Clock, Ctx, FoundationError, type RequestContext, Route } from '../../app/index.ts';
import type { RateLimiter } from '../../app/rate-limit.ts';
import type { PublicSet } from './descriptors.ts';
import { type DomainCache, normaliseHost } from './domains.ts';
import { buildComponents, buildIncidents, buildStatus, PUBLIC_FEED, type PublicFeed } from './feed.ts';
import { confirmLink, hashListed, KEEP_UNSUBSCRIBE_HASH, type LinkV2, readLink, readLinkV2, UNSUBSCRIBE_HASHES, unsubscribeLink, webhookConfirmLink } from './links.ts';
import type { AnySubscriptionMail, SubscriptionMailer } from './mail.ts';
import { type PageReader, pageNotFound, type SnapshotCache } from './pages.ts';
import { placesHeld as heldPlaces } from './places.ts';
import { renderBadge, renderRss } from './render.ts';
import { dateOrNull, object, type Row, str } from './rows.ts';
import { CONFIRM_TTL_SECONDS, type PublicSettings } from './settings.ts';
import { issueTelegramCode, pendingValue, TELEGRAM_CONFIRM_TTL_SECONDS } from './telegram.ts';

export const SNAPSHOTS = Symbol('dozor.public.snapshots');
export const PUBLIC_SETTINGS = Symbol('dozor.public.settings');
export const SUBSCRIPTION_MAILER = Symbol('dozor.public.mailer');
export const EMAIL_LIMITER = Symbol('dozor.public.email-limiter');
/** T-381: subscriptions per webhook host (`HostLimiters`). */
export const HOST_LIMITER = Symbol('dozor.public.host-limiter');

/** T-381 review I-1: the two limits of webhook subscriptions per host. */
export interface HostLimiters {
  /** Per page and host (SUBSCRIBE_LIMITS.webhookHost), checked first. */
  readonly perPage: RateLimiter;
  /** Per host on all pages (SUBSCRIBE_LIMITS.webhookHostAll), the higher ceiling. */
  readonly all: RateLimiter;
}
export const DOMAINS = Symbol('dozor.public.domains');
/** The most subscribers a page holds (settings.ts SUBSCRIBERS_PER_PAGE, checked by `subscriberCap`). */
export const SUBSCRIBER_CAP = Symbol('dozor.public.subscriber-cap');

function readerOf(ctx: RequestContext): PageReader {
  const scopes = ctx.scopes;
  if (scopes === null) throw new FoundationError('a public route has request scopes');
  return { lookup: (slug, fn) => scopes.lookup('public', slug, fn), tenant: (orgId, fn) => scopes.tenant(orgId, {}, fn) };
}

async function lockSubscriber(tenant: TenantScope<ApiModels>, pageId: string, id: string): Promise<Row | null> {
  const [row] = await tenant.query(
    `SELECT id, confirmed_at, unsubscribed_at, confirm_hash, confirm_issued_at FROM subscribers
      WHERE org_id = $1 AND page_id = $2 AND id = $3 FOR NO KEY UPDATE`,
    [tenant.orgId, pageId, id],
  );
  return row ?? null;
}

/**
 * The page row, locked NO KEY UPDATE: subscribe and confirm of one page take their places one after the other, so two requests at the
 * cap never both pass (T-274). Lock order of the worker's fan-out: company KEY SHARE, page, subscribers.
 */
async function lockPage(tenant: TenantScope<ApiModels>, pageId: string, missing: () => ApiError = pageNotFound): Promise<void> {
  const [row] = await tenant.query('SELECT id FROM status_pages WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [tenant.orgId, pageId]);
  if (row === undefined) throw missing();
}

/**
 * Keeps the hash of an unsubscribe link of the subscriber (links.ts v2): written unless it is there, the newest UNSUBSCRIBE_HASHES kept.
 * Runs before the mail with the link is sent (its transaction commits first).
 */
async function keepUnsubscribeHash(tenant: TenantScope<ApiModels>, id: string, hash: Buffer): Promise<void> {
  const [insert, prune] = KEEP_UNSUBSCRIBE_HASH;
  await tenant.query(insert, [tenant.orgId, id, hash]);
  await tenant.query(prune, [tenant.orgId, id, hash, UNSUBSCRIBE_HASHES]);
}

/**
 * Stops a subscriber: the first stop time stays (a link works any number of times), and a pending confirmation link is voided (an old
 * mail cannot subscribe the address again). Writes nothing when there is nothing to change.
 */
async function stopSubscriber(tenant: TenantScope<ApiModels>, id: string, now: Date): Promise<void> {
  await tenant.query(
    `UPDATE subscribers SET unsubscribed_at = coalesce(unsubscribed_at, $3), confirm_hash = NULL, confirm_issued_at = NULL
      WHERE org_id = $1 AND id = $2 AND (unsubscribed_at IS NULL OR confirm_hash IS NOT NULL)`,
    [tenant.orgId, id, now],
  );
}

/** Confirmed, not stopped subscribers of the page of every channel (places.ts). Call with the page locked. */
const placesHeld = (tenant: TenantScope<ApiModels>, pageId: string, cap: number): Promise<number> => heldPlaces(tenant.query, tenant.orgId, pageId, cap);

/** The same refusal for every address (nobody learns from it whether an address is subscribed). */
const pageFull = (): ApiError => new ApiError('limit_reached', 'this page takes no more subscribers');

const emailKey = (email: string): string => createHash('sha256').update(`dozor/status/subscribe\n${email}`).digest('base64url');
/** The limit keys of a webhook host (normal form of `webhookTarget`): per page and host, and per host on all pages. */
export function hostKeys(pageId: string, host: string): { readonly perPage: string; readonly all: string } {
  const key = (text: string): string => createHash('sha256').update(text).digest('base64url');
  return { perPage: key(`dozor/status/subscribe-host/page\n${pageId}\n${host}`), all: key(`dozor/status/subscribe-host\n${host}`) };
}
const invalidLink = (): ApiError => new ApiError('token_invalid', 'the link is not valid');

/** The outbox kind of status page messages (status/updates.ts STATUS_EMAIL_KIND; every channel since T-381, the name is historical). */
const STATUS_KIND = 'status_email';

/**
 * The outbox row of a webhook subscriber's confirmation (T-381): ids, the event and the issue time only. The worker
 * (notifier/status/payload.ts StatusDeliverySchema, subjects `webhook_confirm` / `webhook_manage`) makes the token from them and the
 * signing secret from the keyring, so neither is ever in the outbox. `parent` is the group of the fan-out index (one per subscriber
 * and request). A test pins it against the worker's reader.
 */
export function webhookSubscriptionPayload(pageId: string, subscriberId: string, event: 'confirm' | 'manage', atMs: number): Record<string, unknown> {
  return {
    v: 1,
    source: 'delivery',
    parent: `subscription:${subscriberId}:${String(atMs)}`,
    pageId,
    subscriberId,
    subject: event === 'confirm' ? { type: 'webhook_confirm', issuedAt: atMs } : { type: 'webhook_manage' },
  };
}

/**
 * A webhook URL as it is stored and called: the URL of the contract (a plain http(s) URL without credentials) in its normal form,
 * without the fragment (a client never sends it). Whether its host may be called is the worker's (http.ts: resolved addresses, no
 * redirects, the allowed schemes); a URL the worker refuses fails its confirmation and is never confirmed. The host is in its normal
 * form (review I-1): lower case (the URL parser's), final dots dropped, so `HOOKS.example.` and `hooks.example` are one URL and one
 * limit key.
 */
export function webhookTarget(value: string): { readonly url: string; readonly host: string } {
  const refuse = (): ApiError => new ApiError('validation_failed', 'not a webhook URL', { field: 'body.value' });
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw refuse();
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw refuse();
  url.hash = '';
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (host === '' || host.startsWith('.')) throw refuse();
  if (host !== url.hostname) url.hostname = host;
  if (url.username !== '' || url.password !== '' || url.hostname !== host || url.href.length > MAX_URL_LENGTH) throw refuse();
  return { url: url.href, host };
}

/** The page of a slug, for a write: its company, id, name and options (subscriptions on or off). */
async function findPage(ctx: RequestContext, slug: string): Promise<{ orgId: string; id: string; name: string; subscriptions: boolean }> {
  const reader = readerOf(ctx);
  const found = await reader.lookup(slug, async (scope) => {
    const [row] = await scope.query('SELECT org_id, id, name, options FROM status_pages WHERE slug = $1', [slug]);
    return row === undefined ? null : { orgId: str(row, 'org_id'), id: str(row, 'id'), name: str(row, 'name'), options: object(row, 'options') };
  });
  if (found === null) throw pageNotFound();
  return { orgId: found.orgId, id: found.id, name: found.name, subscriptions: found.options['subscriptions'] !== false };
}

/**
 * Confirm by a v2 link (T-270): the company, page and subscriber of the token, never the slug of the path (a renamed page keeps its
 * links). The hash is checked before anything is locked, so a token that is not the subscriber's locks no page; again under the locks.
 */
async function confirmV2(ctx: RequestContext, link: LinkV2, cap: number): Promise<void> {
  const scopes = ctx.scopes;
  if (scopes === null) throw new FoundationError('a public route has request scopes');
  await scopes.tenant(link.orgId, {}, async (tenant) => {
    // a telegram subscriber is confirmed in its chat (telegram.ts), never by a link of this route
    const [seen] = await tenant.query("SELECT confirm_hash FROM subscribers WHERE org_id = $1 AND page_id = $2 AND id = $3 AND type <> 'telegram'", [
      tenant.orgId,
      link.pageId,
      link.subscriberId,
    ]);
    if (seen === undefined || !hashListed(link.hash, [seen['confirm_hash']])) throw invalidLink();
    await lockPage(tenant, link.pageId, invalidLink);
    const row = await lockSubscriber(tenant, link.pageId, link.subscriberId);
    // Another request, a stop or a confirm in between: the hash under the lock decides (a stop clears it).
    if (row === null || !hashListed(link.hash, [row['confirm_hash']])) throw invalidLink();
    const issued = dateOrNull(row, 'confirm_issued_at');
    if (issued === null) throw invalidLink();
    if (ctx.now.getTime() - issued.getTime() >= CONFIRM_TTL_SECONDS * 1000) throw new ApiError('token_expired', 'the link has expired, subscribe again');
    // A row that holds no place (unconfirmed or stopped) takes one now, only if one is free; a confirmed, not stopped row confirms again.
    const holds = dateOrNull(row, 'confirmed_at') !== null && dateOrNull(row, 'unsubscribed_at') === null;
    if (!holds && (await placesHeld(tenant, link.pageId, cap)) >= cap) throw pageFull();
    await tenant.query('UPDATE subscribers SET confirmed_at = coalesce(confirmed_at, $3), unsubscribed_at = NULL WHERE org_id = $1 AND id = $2', [
      tenant.orgId,
      link.subscriberId,
      ctx.now,
    ]);
  });
}

/**
 * The first steps of every subscribe request in the tenant scope of the page's company: the components must be the page's, the company
 * row KEY SHARE (the insert names it, backend.md), the page NO KEY UPDATE, then the cap (T-274): a full page refuses every request
 * alike, also of a subscribed address, before anything is read about it.
 */
async function openPage(tenant: TenantScope<ApiModels>, pageId: string, wanted: readonly string[], cap: number): Promise<void> {
  const { models, transaction, orgId } = tenant;
  const known = await tenant.query('SELECT id FROM status_components WHERE org_id = $1 AND page_id = $2', [orgId, pageId]);
  const ids = new Set(known.map((c) => str(c, 'id')));
  if (wanted.some((id) => !ids.has(id))) throw new ApiError('validation_failed', 'a component is not on this page', { field: 'body.component_ids' });
  await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.KEY_SHARE });
  await lockPage(tenant, pageId);
  if ((await placesHeld(tenant, pageId, cap)) >= cap) throw pageFull();
}

/** Unsubscribe by a v2 link (T-270): by company, page and subscriber of the token; any number of times, the same answer. */
async function unsubscribeV2(ctx: RequestContext, link: LinkV2): Promise<void> {
  const scopes = ctx.scopes;
  if (scopes === null) throw new FoundationError('a public route has request scopes');
  await scopes.tenant(link.orgId, {}, async (tenant) => {
    const row = await lockSubscriber(tenant, link.pageId, link.subscriberId);
    const kept = row === null ? [] : await tenant.query('SELECT link_hash FROM unsubscribe_links WHERE org_id = $1 AND subscriber_id = $2', [tenant.orgId, link.subscriberId]);
    // A subscriber that is gone (the page or the subscriber deleted) cannot be told from a made-up token: token_invalid, nothing written.
    if (row === null || !hashListed(link.hash, kept.map((one) => one['link_hash']))) throw invalidLink();
    await stopSubscriber(tenant, link.subscriberId, ctx.now);
  });
}

export function publicController(set: PublicSet): Type<unknown> {
  @Controller()
  class PublicController {
    constructor(
      @Inject(SNAPSHOTS) private readonly snapshots: SnapshotCache,
      @Inject(PUBLIC_FEED) private readonly feed: PublicFeed,
      @Inject(PUBLIC_SETTINGS) private readonly settings: PublicSettings,
      @Inject(SUBSCRIPTION_MAILER) private readonly mailer: SubscriptionMailer,
      @Inject(EMAIL_LIMITER) private readonly emails: RateLimiter,
      @Inject(CLOCK) private readonly clock: Clock,
      @Inject(DOMAINS) private readonly domains: DomainCache,
      @Inject(SUBSCRIBER_CAP) private readonly cap: number,
      @Inject(HOST_LIMITER) private readonly hosts: HostLimiters,
    ) {}

    @Route(set.status)
    async status(@Ctx() ctx: RequestContext<PublicSet['status']>): Promise<unknown> {
      const snap = await this.snapshots.get(readerOf(ctx), ctx.params.page, ctx.now);
      return buildStatus(snap.page, snap.rows, snap.at, this.feed.params);
    }

    @Route(set.components)
    async components(@Ctx() ctx: RequestContext<PublicSet['components']>): Promise<unknown> {
      const snap = await this.snapshots.get(readerOf(ctx), ctx.params.page, ctx.now);
      return buildComponents(snap.page, snap.rows, snap.at, this.feed.params);
    }

    @Route(set.incidents)
    async incidents(@Ctx() ctx: RequestContext<PublicSet['incidents']>): Promise<unknown> {
      const snap = await this.snapshots.get(readerOf(ctx), ctx.params.page, ctx.now);
      return buildIncidents(snap.page, snap.rows, this.feed.params);
    }

    @Route(set.badge)
    async badge(@Ctx() ctx: RequestContext<PublicSet['badge']>): Promise<unknown> {
      const snap = await this.snapshots.get(readerOf(ctx), ctx.params.page, ctx.now);
      return renderBadge(snap.page.name, buildStatus(snap.page, snap.rows, snap.at, this.feed.params).state);
    }

    /** RSS 2.0 of the published updates (T-269: a descriptor of the contract, `application/rss+xml`; before, an edge middleware). */
    @Route(set.feed)
    async rss(@Ctx() ctx: RequestContext<PublicSet['feed']>): Promise<unknown> {
      const snap = await this.snapshots.get(readerOf(ctx), ctx.params.page, ctx.now);
      const origin = this.settings.publicUrl;
      const link = origin === null ? null : `${origin}/${snap.page.slug}`;
      return renderRss({ title: snap.page.name, link, incidents: buildIncidents(snap.page, snap.rows, this.feed.params) }, ctx.now);
    }

    @Route(set.subscribe)
    async subscribe(@Ctx() ctx: RequestContext<PublicSet['subscribe']>): Promise<unknown> {
      const body = ctx.body;
      // RSS needs no subscription: the feed is public (`/{page}/feed.rss`). The page must exist all the same.
      if (body.type === 'rss') {
        await findPage(ctx, ctx.params.page);
        return { accepted: true };
      }
      if (body.type === 'telegram') return this.#telegram(ctx, body.component_ids);
      if (body.type === 'webhook') return this.#webhook(ctx, body.value, body.component_ids);
      const { linkKeys, publicUrl } = this.settings;
      if (linkKeys === null || publicUrl === null || this.settings.smtp === null) throw new ApiError('unavailable', 'email subscriptions are not available yet');
      const email = body.value.trim().toLowerCase();
      if (!isPlainAddress(email)) throw new ApiError('validation_failed', 'this address cannot receive mail', { field: 'body.value' });
      this.emails.check(emailKey(email), this.clock().getTime());
      const page = await findPage(ctx, ctx.params.page);
      if (!page.subscriptions) throw new ApiError('unsupported', 'this page takes no subscriptions');
      const wanted = [...new Set(body.component_ids.map((id) => id.toLowerCase()))];
      const scopes = ctx.scopes;
      if (scopes === null) throw new FoundationError('a public route has request scopes');
      type Links = { readonly mail: 'manage'; readonly unsubscribe: string } | { readonly mail: 'confirm'; readonly unsubscribe: string; readonly confirm: string };
      const links = await scopes.tenant(page.orgId, {}, async (tenant): Promise<Links> => {
        const { orgId } = tenant;
        // The cap (T-274) is of confirmed subscribers only, so whether this address has a row never changes the answer here or to the
        // next request.
        await openPage(tenant, page.id, wanted, this.cap);
        await tenant.query(
          `INSERT INTO subscribers (org_id, id, page_id, type, value, component_ids) VALUES ($1, $2, $3, 'email', $4, $5::uuid[])
           ON CONFLICT (org_id, page_id, type, value) DO NOTHING`,
          [orgId, uuidv7(), page.id, email, wanted],
        );
        const [row] = await tenant.query(
          `SELECT id, confirmed_at, unsubscribed_at FROM subscribers WHERE org_id = $1 AND page_id = $2 AND type = 'email' AND value = $3 FOR NO KEY UPDATE`,
          [orgId, page.id, email],
        );
        if (row === undefined) throw new FoundationError('a subscriber written in this transaction is missing');
        const ref = { orgId, pageId: page.id, subscriberId: str(row, 'id') };
        // T-270: links are stored as hashes before the mail leaves (links.ts v2). The unsubscribe link is the subscriber's lasting one.
        const unsubscribe = unsubscribeLink(linkKeys, ref);
        await keepUnsubscribeHash(tenant, ref.subscriberId, unsubscribe.hash);
        // Confirmed and not stopped (T-271): nothing changes (an unconfirmed request never changes a confirmed choice), the address gets
        // the manage mail (its unsubscribe link). The answer and the number of mails are the same as for a new address, so nobody learns
        // from the API whether an address is subscribed.
        if (dateOrNull(row, 'confirmed_at') !== null && dateOrNull(row, 'unsubscribed_at') === null) return { mail: 'manage', unsubscribe: unsubscribe.token };
        // Pending: the newest choice of components wins, and so does the newest confirmation link (an older one answers token_invalid).
        // Stopped: unconfirmed again until the new link is opened.
        const confirm = confirmLink(ref);
        await tenant.query(
          `UPDATE subscribers SET component_ids = $3::uuid[], confirmed_at = CASE WHEN unsubscribed_at IS NULL THEN confirmed_at ELSE NULL END,
                  confirm_hash = $4, confirm_issued_at = $5
            WHERE org_id = $1 AND id = $2`,
          [orgId, ref.subscriberId, wanted, confirm.hash, ctx.now],
        );
        return { mail: 'confirm', unsubscribe: unsubscribe.token, confirm: confirm.token };
      });
      const pageUrl = `${publicUrl}/${encodeURIComponent(ctx.params.page)}`;
      const link = (purpose: 'confirm' | 'unsubscribe', token: string): string => `${pageUrl}/subscription?${purpose}=${token}`;
      const mail: AnySubscriptionMail =
        links.mail === 'manage'
          ? { kind: 'manage', to: email, pageName: page.name, pageUrl, unsubscribeUrl: link('unsubscribe', links.unsubscribe) }
          : { kind: 'confirm', to: email, pageName: page.name, confirmUrl: link('confirm', links.confirm), unsubscribeUrl: link('unsubscribe', links.unsubscribe) };
      ctx.afterCommit(() => this.mailer.send(mail));
      return { accepted: true };
    }

    /**
     * Telegram (T-381, telegram.ts): a pending subscriber with the choice of components and the hash of a one-time code; the answer is
     * the link to the shared bot. The chat is the one that presses «Start»; `value` of the request is ignored. Expired pending rows of
     * the page are deleted here, so requests nobody confirms do not pile up.
     */
    async #telegram(ctx: RequestContext<PublicSet['subscribe']>, componentIds: readonly string[]): Promise<unknown> {
      const bot = this.settings.telegramBot ?? null;
      if (bot === null || this.settings.linkKeys === null || this.settings.publicUrl === null) throw new ApiError('unavailable', 'telegram subscriptions are not available');
      const page = await findPage(ctx, ctx.params.page);
      if (!page.subscriptions) throw new ApiError('unsupported', 'this page takes no subscriptions');
      const wanted = [...new Set(componentIds.map((id) => id.toLowerCase()))];
      const scopes = ctx.scopes;
      if (scopes === null) throw new FoundationError('a public route has request scopes');
      const code = await scopes.tenant(page.orgId, {}, async (tenant) => {
        const { orgId } = tenant;
        await openPage(tenant, page.id, wanted, this.cap);
        await tenant.query(
          `DELETE FROM subscribers WHERE org_id = $1 AND page_id = $2 AND type = 'telegram' AND confirmed_at IS NULL AND value LIKE 'pending:%'
              AND (confirm_issued_at IS NULL OR confirm_issued_at <= $3)`,
          [orgId, page.id, new Date(ctx.now.getTime() - TELEGRAM_CONFIRM_TTL_SECONDS * 1000)],
        );
        const id = uuidv7();
        await tenant.query("INSERT INTO subscribers (org_id, id, page_id, type, value, component_ids) VALUES ($1, $2, $3, 'telegram', $4, $5::uuid[])", [
          orgId,
          id,
          page.id,
          pendingValue(id),
          wanted,
        ]);
        const issued = issueTelegramCode(orgId, id);
        await tenant.query('UPDATE subscribers SET confirm_hash = $3, confirm_issued_at = $4 WHERE org_id = $1 AND id = $2', [orgId, id, issued.hash, ctx.now]);
        return issued.code;
      });
      return { accepted: true, confirm_url: `https://t.me/${bot}?start=${code.expose()}` };
    }

    /**
     * Webhook (T-381): like an address, but the confirmation is a signed POST to the URL, sent by the worker through the outbox (its
     * SSRF checks: resolved addresses, no redirects). The row is written in this transaction; the token is made again by the worker
     * from the ids and the issue time (links.ts webhookConfirmLink), the signing secret from the keyring. A confirmed URL asking
     * again gets its secret and unsubscribe token again (event `manage`); the answer is the same 202 for every URL.
     */
    async #webhook(ctx: RequestContext<PublicSet['subscribe']>, value: string, componentIds: readonly string[]): Promise<unknown> {
      const { linkKeys, publicUrl } = this.settings;
      if (linkKeys === null || publicUrl === null) throw new ApiError('unavailable', 'webhook subscriptions are not available');
      const target = webhookTarget(value);
      const page = await findPage(ctx, ctx.params.page);
      if (!page.subscriptions) throw new ApiError('unsupported', 'this page takes no subscriptions');
      // Review I-1: per page and host first, so one page's flood spends at most its own share of the host's ceiling on all pages
      const keys = hostKeys(page.id, target.host);
      const nowMs = this.clock().getTime();
      this.hosts.perPage.check(keys.perPage, nowMs);
      this.hosts.all.check(keys.all, nowMs);
      const wanted = [...new Set(componentIds.map((id) => id.toLowerCase()))];
      const scopes = ctx.scopes;
      if (scopes === null) throw new FoundationError('a public route has request scopes');
      await scopes.tenant(page.orgId, {}, async (tenant) => {
        const { orgId } = tenant;
        await openPage(tenant, page.id, wanted, this.cap);
        await tenant.query(
          `INSERT INTO subscribers (org_id, id, page_id, type, value, component_ids) VALUES ($1, $2, $3, 'webhook', $4, $5::uuid[])
           ON CONFLICT (org_id, page_id, type, value) DO NOTHING`,
          [orgId, uuidv7(), page.id, target.url, wanted],
        );
        const [row] = await tenant.query(
          `SELECT id, confirmed_at, unsubscribed_at FROM subscribers WHERE org_id = $1 AND page_id = $2 AND type = 'webhook' AND value = $3 FOR NO KEY UPDATE`,
          [orgId, page.id, target.url],
        );
        if (row === undefined) throw new FoundationError('a subscriber written in this transaction is missing');
        const subscriberId = str(row, 'id');
        const atMs = ctx.now.getTime();
        let event: 'confirm' | 'manage' = 'manage';
        // Confirmed and not stopped: nothing changes (as for an address); otherwise the newest request's choice and link win.
        if (dateOrNull(row, 'confirmed_at') === null || dateOrNull(row, 'unsubscribed_at') !== null) {
          event = 'confirm';
          const confirm = webhookConfirmLink(linkKeys, { orgId, pageId: page.id, subscriberId }, atMs);
          await tenant.query(
            `UPDATE subscribers SET component_ids = $3::uuid[], confirmed_at = CASE WHEN unsubscribed_at IS NULL THEN confirmed_at ELSE NULL END,
                    confirm_hash = $4, confirm_issued_at = $5
              WHERE org_id = $1 AND id = $2`,
            [orgId, subscriberId, wanted, confirm.hash, ctx.now],
          );
        }
        // the POST goes through the outbox, in this transaction (backend rules)
        await tenant.query('INSERT INTO outbox (org_id, kind, payload) VALUES ($1, $2, $3::jsonb)', [
          orgId,
          STATUS_KIND,
          JSON.stringify(webhookSubscriptionPayload(page.id, subscriberId, event, atMs)),
        ]);
      });
      return { accepted: true };
    }

    @Route(set.confirm)
    async confirm(@Ctx() ctx: RequestContext<PublicSet['confirm']>): Promise<unknown> {
      const link = readLinkV2(ctx.body.token, 'confirm');
      if (link !== null) {
        await confirmV2(ctx, link, this.cap);
        return { confirmed: true };
      }
      // v1 (links of mails sent before T-270): signed, found by the slug of the path.
      const claims = this.settings.linkKeys === null ? null : readLink(this.settings.linkKeys, ctx.body.token, 'confirm');
      if (claims === null) throw invalidLink();
      const nowS = Math.floor(ctx.now.getTime() / 1000);
      if (claims.issuedAt > nowS + 300) throw invalidLink();
      if (nowS - claims.issuedAt >= CONFIRM_TTL_SECONDS) throw new ApiError('token_expired', 'the link has expired, subscribe again');
      const page = await findPage(ctx, ctx.params.page);
      if (page.id !== claims.pageId) throw invalidLink();
      const scopes = ctx.scopes;
      if (scopes === null) throw new FoundationError('a public route has request scopes');
      await scopes.tenant(page.orgId, {}, async (tenant) => {
        await lockPage(tenant, page.id);
        const row = await lockSubscriber(tenant, page.id, claims.subscriberId);
        if (row === null) throw invalidLink();
        // A stop after the link was sent voids it: an old mail cannot subscribe somebody again.
        const stopped = dateOrNull(row, 'unsubscribed_at');
        if (stopped !== null && Math.floor(stopped.getTime() / 1000) >= claims.issuedAt) throw invalidLink();
        // A row that holds no place (unconfirmed or stopped) takes one now, only if one is free; the page lock orders parallel confirms.
        // A confirmed, not stopped row confirms again without a check (the same answer as before).
        const holds = dateOrNull(row, 'confirmed_at') !== null && stopped === null;
        if (!holds && (await placesHeld(tenant, page.id, this.cap)) >= this.cap) throw pageFull();
        await tenant.query('UPDATE subscribers SET confirmed_at = coalesce(confirmed_at, $3), unsubscribed_at = NULL WHERE org_id = $1 AND id = $2', [
          tenant.orgId,
          claims.subscriberId,
          ctx.now,
        ]);
      });
      return { confirmed: true };
    }

    @Route(set.unsubscribe)
    async unsubscribe(@Ctx() ctx: RequestContext<PublicSet['unsubscribe']>): Promise<unknown> {
      const link = readLinkV2(ctx.body.token, 'unsubscribe');
      if (link !== null) {
        await unsubscribeV2(ctx, link);
        return { unsubscribed: true };
      }
      // v1 (links of mails sent before T-270): signed, found by the slug of the path.
      const claims = this.settings.linkKeys === null ? null : readLink(this.settings.linkKeys, ctx.body.token, 'unsubscribe');
      if (claims === null) throw invalidLink();
      const page = await findPage(ctx, ctx.params.page);
      if (page.id !== claims.pageId) throw invalidLink();
      const scopes = ctx.scopes;
      if (scopes === null) throw new FoundationError('a public route has request scopes');
      await scopes.tenant(page.orgId, {}, async (tenant) => {
        const row = await lockSubscriber(tenant, page.id, claims.subscriberId);
        // Gone or stopped already: the same answer (a link works any number of times).
        if (row !== null) await stopSubscriber(tenant, claims.subscriberId, ctx.now);
      });
      return { unsubscribed: true };
    }

    // Declared last on purpose: Express tries routes in the order they are bound, so `/domains/badge.svg` and `/domains/feed.rss`
    // stay the badge and the feed of a page named `domains` (descriptors.ts). A name the rules refuse is the same 404 as an unknown or unverified one.
    @Route(set.domain)
    async domain(@Ctx() ctx: RequestContext<PublicSet['domain']>): Promise<unknown> {
      const host = normaliseHost(ctx.params.host);
      if (host === null) throw pageNotFound();
      const scopes = ctx.scopes;
      if (scopes === null) throw new FoundationError('a public route has request scopes');
      const page = await this.domains.get((name, fn) => scopes.lookup('public', name, fn), host, ctx.now);
      return { page };
    }
  }
  return PublicController;
}
