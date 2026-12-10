// The public status API: state, components, incidents, badge, RSS feed, subscriptions (double opt-in by mail, confirm, unsubscribe). No token,
// no cookie; one controller per prefix of PUBLIC_API_PREFIXES (Q-68). Reads come from the 30 s snapshot (pages.ts). Writes run in the
// one request-owned tenant scope (`ctx.scopes.tenant`), after the page was found by its slug.
import { createHash } from 'node:crypto';
import { Controller, Inject, type Type } from '@nestjs/common';
import { isPlainAddress } from '@dozor/mailer/mailer';
import { uuidv7 } from '@dozor/database/client';
import type { TenantScope } from '@dozor/database/client';
import { ApiError, type ApiModels, CLOCK, type Clock, Ctx, FoundationError, type RequestContext, Route } from '../../app/index.ts';
import type { RateLimiter } from '../../app/rate-limit.ts';
import type { PublicSet } from './descriptors.ts';
import { type DomainCache, normaliseHost } from './domains.ts';
import { buildComponents, buildIncidents, buildStatus, PUBLIC_FEED, type PublicFeed } from './feed.ts';
import { readLink, signLink } from './links.ts';
import type { AnySubscriptionMail, SubscriptionMailer } from './mail.ts';
import { type PageReader, pageNotFound, type SnapshotCache } from './pages.ts';
import { renderBadge, renderRss } from './render.ts';
import { date, dateOrNull, int, object, type Row, str } from './rows.ts';
import { CONFIRM_TTL_SECONDS, type PublicSettings } from './settings.ts';

export const SNAPSHOTS = Symbol('dozor.public.snapshots');
export const PUBLIC_SETTINGS = Symbol('dozor.public.settings');
export const SUBSCRIPTION_MAILER = Symbol('dozor.public.mailer');
export const EMAIL_LIMITER = Symbol('dozor.public.email-limiter');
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
    'SELECT id, confirmed_at, unsubscribed_at, created_at FROM subscribers WHERE org_id = $1 AND page_id = $2 AND id = $3 FOR NO KEY UPDATE',
    [tenant.orgId, pageId, id],
  );
  return row ?? null;
}

/**
 * The page row, locked NO KEY UPDATE: subscribe and confirm of one page take their places one after the other, so two requests at the
 * cap never both pass (T-274). Lock order of the worker's fan-out: company KEY SHARE, page, subscribers.
 */
async function lockPage(tenant: TenantScope<ApiModels>, pageId: string): Promise<void> {
  const [row] = await tenant.query('SELECT id FROM status_pages WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [tenant.orgId, pageId]);
  if (row === undefined) throw pageNotFound();
}

/** Asked for before this holds no place any more: its confirm link has expired (CONFIRM_TTL_SECONDS). */
const heldSince = (now: Date): Date => new Date(now.getTime() - CONFIRM_TTL_SECONDS * 1000);

/** Whether a subscriber row holds a place of the cap: not stopped, and confirmed or asked for within the link's life. */
function holdsPlace(row: Row, since: Date): boolean {
  if (dateOrNull(row, 'unsubscribed_at') !== null) return false;
  return dateOrNull(row, 'confirmed_at') !== null || date(row, 'created_at').getTime() > since.getTime();
}

/** The places held on a page (counted up to `cap`: the answer is only compared with it). Call with the page locked. */
async function placesHeld(tenant: TenantScope<ApiModels>, pageId: string, since: Date, cap: number): Promise<number> {
  const [row] = await tenant.query(
    `SELECT count(*)::int AS held FROM (
       SELECT 1 FROM subscribers WHERE org_id = $1 AND page_id = $2 AND unsubscribed_at IS NULL AND (confirmed_at IS NOT NULL OR created_at > $3) LIMIT $4
     ) AS places`,
    [tenant.orgId, pageId, since, cap],
  );
  if (row === undefined) throw new FoundationError('a count has a row');
  return int(row, 'held');
}

/** The same refusal for every address (nobody learns from it whether an address is subscribed). */
const pageFull = (): ApiError => new ApiError('limit_reached', 'this page takes no more subscribers');

const emailKey = (email: string): string => createHash('sha256').update(`dozor/status/subscribe\n${email}`).digest('base64url');
const invalidLink = (): ApiError => new ApiError('token_invalid', 'the link is not valid');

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
      if (body.type !== 'email') throw new ApiError('unsupported', 'only email and RSS subscriptions are available yet', { field: 'body.type' });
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
      const subscriber = await scopes.tenant(page.orgId, {}, async (tenant): Promise<{ readonly id: string; readonly mail: 'confirm' | 'manage' }> => {
        const { models, transaction, orgId } = tenant;
        const known = await tenant.query('SELECT id FROM status_components WHERE org_id = $1 AND page_id = $2', [orgId, page.id]);
        const ids = new Set(known.map((c) => str(c, 'id')));
        if (wanted.some((id) => !ids.has(id))) throw new ApiError('validation_failed', 'a component is not on this page', { field: 'body.component_ids' });
        // The company row is named by the insert (backend.md): KEY SHARE first.
        await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.KEY_SHARE });
        // The cap (T-274): a full page refuses every address alike, also one that holds a place, before anything is read about it.
        await lockPage(tenant, page.id);
        if ((await placesHeld(tenant, page.id, heldSince(ctx.now), this.cap)) >= this.cap) throw pageFull();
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
        const id = str(row, 'id');
        // Confirmed and not stopped (T-271): nothing changes (an unconfirmed request never changes a confirmed choice), the address gets
        // the manage mail (its unsubscribe link). The answer and the number of mails are the same as for a new address, so nobody learns
        // from the API whether an address is subscribed.
        if (dateOrNull(row, 'confirmed_at') !== null && dateOrNull(row, 'unsubscribed_at') === null) return { id, mail: 'manage' };
        // Pending: the newest choice of components wins. Stopped: unconfirmed again until the new link is opened.
        await tenant.query(
          `UPDATE subscribers SET component_ids = $3::uuid[], confirmed_at = CASE WHEN unsubscribed_at IS NULL THEN confirmed_at ELSE NULL END
            WHERE org_id = $1 AND id = $2`,
          [orgId, id, wanted],
        );
        return { id, mail: 'confirm' };
      });
      const issuedAt = Math.floor(ctx.now.getTime() / 1000);
      const pageUrl = `${publicUrl}/${encodeURIComponent(ctx.params.page)}`;
      const link = (purpose: 'confirm' | 'unsubscribe'): string =>
        `${pageUrl}/subscription?${purpose}=${signLink(linkKeys, { purpose, pageId: page.id, subscriberId: subscriber.id, issuedAt })}`;
      const mail: AnySubscriptionMail =
        subscriber.mail === 'manage'
          ? { kind: 'manage', to: email, pageName: page.name, pageUrl, unsubscribeUrl: link('unsubscribe') }
          : { kind: 'confirm', to: email, pageName: page.name, confirmUrl: link('confirm'), unsubscribeUrl: link('unsubscribe') };
      ctx.afterCommit(() => this.mailer.send(mail));
      return { accepted: true };
    }

    @Route(set.confirm)
    async confirm(@Ctx() ctx: RequestContext<PublicSet['confirm']>): Promise<unknown> {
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
        // A row that holds no place (stopped, or asked for so long ago that it no longer counts) takes one now: only if one is free.
        const since = heldSince(ctx.now);
        if (!holdsPlace(row, since) && (await placesHeld(tenant, page.id, since, this.cap)) >= this.cap) throw pageFull();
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
      const claims = this.settings.linkKeys === null ? null : readLink(this.settings.linkKeys, ctx.body.token, 'unsubscribe');
      if (claims === null) throw invalidLink();
      const page = await findPage(ctx, ctx.params.page);
      if (page.id !== claims.pageId) throw invalidLink();
      const scopes = ctx.scopes;
      if (scopes === null) throw new FoundationError('a public route has request scopes');
      await scopes.tenant(page.orgId, {}, async (tenant) => {
        const row = await lockSubscriber(tenant, page.id, claims.subscriberId);
        // Gone or stopped already: the same answer (a link works any number of times).
        if (row !== null && dateOrNull(row, 'unsubscribed_at') === null) {
          await tenant.query('UPDATE subscribers SET unsubscribed_at = $3 WHERE org_id = $1 AND id = $2', [tenant.orgId, claims.subscriberId, ctx.now]);
        }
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
