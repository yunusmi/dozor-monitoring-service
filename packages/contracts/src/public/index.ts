// Public status API: no token, cached by the CDN for 30 s. Every response here is shown to anonymous visitors.
import { z } from 'zod';
import { Email, HttpsUrl, NONE, Name, PUBLIC, Url, Slug, StatusUpdateState, Timestamp, Uuid, defineEndpoint, list, text } from '../common/index.ts';

export const PUBLIC_CACHE_SECONDS = 30;
export const PageParams = z.strictObject({ page: Slug });

/** Overall state; the mapping from incident severity is an open question (Q-33). */
export const PUBLIC_STATES = ['operational', 'degraded', 'partial_outage', 'major_outage', 'maintenance'] as const;
export const PublicState = z.enum(PUBLIC_STATES);

/**
 * The id of a published object (an incident or a maintenance of the page; T-269). It is opaque: derived from the page and the internal
 * id so it cannot be turned back into it, stable for the page, a UUID in form. It is never the id of an incident, check, service or
 * company of the API, and the same object has another public id on another page.
 */
export const PublicId = Uuid.describe('Opaque public id: stable for this page, a UUID in form, never an internal id of the company.');

export const PublicUpdate = z.object({ state: StatusUpdateState, message: text(4000), at: Timestamp });
export const PublicIncident = z.object({
  id: PublicId,
  title: text(300),
  state: StatusUpdateState,
  started_at: Timestamp,
  resolved_at: Timestamp.nullable(),
  updates: list(PublicUpdate, 200),
});
export const PublicMaintenance = z.object({ id: PublicId, title: text(200), starts_at: Timestamp, ends_at: Timestamp, message: text(4000) });
/**
 * The name of the page as its editor stored it (StatusPage.name, at most 120 characters, customer text: a client shows it escaped).
 * Optional (T-295, additive): an API from before T-295 does not send it, and an API leaves it out when the stored name cannot be
 * shown (blank once cut to the bound); a client then shows the slug.
 */
export const PublicPageName = Name.describe('The page name (customer text, shown escaped); absent when it cannot be shown: show the slug.');

export const PublicStatus = z.object({
  name: PublicPageName.optional(),
  state: PublicState,
  incidents: list(PublicIncident, 100),
  maintenance: list(PublicMaintenance, 100),
});

export const MAX_UPTIME_DAYS = 90;
export const UptimeDay = z.object({
  /** `YYYY-MM-DD` in the page time zone. */
  date: z.string().length(10).regex(/^\d{4}-\d{2}-\d{2}$/),
  uptime: z.number().min(0).max(100).nullable(),
  state: PublicState,
});
export const PublicComponent = z.object({
  id: Uuid,
  name: text(120),
  state: PublicState,
  uptime_90d: z.number().min(0).max(100).nullable(),
  days: list(UptimeDay, MAX_UPTIME_DAYS),
});

export const SUBSCRIBER_TYPES = ['email', 'telegram', 'webhook', 'rss'] as const;
/**
 * Double opt-in. email: a link mailed to `value`. webhook: a signed POST to the URL `value` carries the confirmation token and the
 * signing secret of the subscription (T-381). telegram: the answer carries `confirm_url`, a link to the shared Dozor bot; pressing
 * «Start» in the private chat with the bot confirms that chat. Its `value` is optional since T-381 (additive) and ignored: the chat
 * is the one that pressed «Start», never a value a client typed.
 */
const components = z.array(Uuid).max(100);
export const SubscribeRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('email'), value: Email, component_ids: components }),
  z.strictObject({ type: z.literal('telegram'), value: text(200, 1).optional(), component_ids: components }),
  z.strictObject({ type: z.literal('webhook'), value: Url, component_ids: components }),
  z.strictObject({ type: z.literal('rss'), component_ids: components }),
]);
/**
 * `confirm_url` (T-381, additive): only for a telegram subscription, `https://t.me/<bot>?start=<code>`. The code confirms one chat, once,
 * for a short time; it is a credential until used, so the answer is never stored for an Idempotency-Key replay.
 */
export const SubscribeAccepted = z.object({ accepted: z.literal(true), confirm_url: HttpsUrl.optional() });

/** The token of a link of a subscription mail (`v1.<payload>.<mac>`, signed, not stored); the page of apps/status POSTs it. */
export const LinkTokenBody = z.strictObject({ token: text(300, 1) });
export const SubscriptionConfirmed = z.object({ confirmed: z.literal(true) });
export const SubscriptionStopped = z.object({ unsubscribed: z.literal(true) });

/** The longest RSS document the feed may answer (the pipeline checks only that it is text). */
export const MAX_FEED_LENGTH = 10_000_000;

/** The longest `{host}` of the domain look-up: a Host value as a browser sent it (a name of 253 letters, a final dot and a port). */
export const MAX_HOST_PARAM = 260;
/** `{host}`: the Host value as a browser sent it; the API lower-cases it, drops the port and the final dot, then applies the domain rules. */
export const DomainParams = z.strictObject({ host: text(MAX_HOST_PARAM, 1) });
/** The slug of the page a verified custom domain shows (apps/status routes a request by its Host; T-294). */
export const DomainAnswer = z.object({ page: Slug });

/** Overall state, open incidents, maintenance */
export const publicStatus = defineEndpoint({ ...NONE, id: 'public.status', method: 'GET', path: '/public/v1/{page}/status', auth: PUBLIC, params: PageParams, response: PublicStatus, summary: 'Overall state, open incidents, maintenance' });

/** Components with 90-day uptime */
export const publicComponents = defineEndpoint({ ...NONE, id: 'public.components', method: 'GET', path: '/public/v1/{page}/components', auth: PUBLIC, params: PageParams, response: list(PublicComponent, 100), summary: 'Components with 90-day uptime' });

/** Incident history */
export const publicIncidents = defineEndpoint({ ...NONE, id: 'public.incidents', method: 'GET', path: '/public/v1/{page}/incidents', auth: PUBLIC, params: PageParams, response: list(PublicIncident, 100), summary: 'Incident history' });

/** SVG badge */
export const publicBadge = defineEndpoint({ ...NONE, id: 'public.badge', method: 'GET', path: '/public/v1/{page}/badge.svg', auth: PUBLIC, params: PageParams, response: text(65_536), contentType: 'image/svg+xml', summary: 'SVG badge' });

/** Subscribe to updates (double opt-in). The answer is not stored for a replay (T-381: it may carry the code of a Telegram link). */
export const publicSubscribe = defineEndpoint({ ...NONE, id: 'public.subscribe', audited: false, storeResponse: false, method: 'POST', path: '/public/v1/{page}/subscribe', auth: PUBLIC, params: PageParams, body: SubscribeRequest, response: SubscribeAccepted, status: 202, summary: 'Subscribe to updates (double opt-in)' });

/** RSS 2.0 of the published updates */
export const publicFeed = defineEndpoint({ ...NONE, id: 'public.feed', method: 'GET', path: '/public/v1/{page}/feed.rss', auth: PUBLIC, params: PageParams, response: text(MAX_FEED_LENGTH), contentType: 'application/rss+xml', summary: 'RSS 2.0 of the published updates' });

/**
 * Confirm an email or webhook subscription (the token of the confirmation mail or of the confirmation POST to the webhook; it expires).
 * A Telegram subscription is confirmed in the chat with the bot (`confirm_url` of the subscribe answer), not here.
 */
export const publicSubscriptionConfirm = defineEndpoint({ ...NONE, id: 'public.subscription.confirm', audited: false, idempotent: false, method: 'POST', path: '/public/v1/{page}/subscriptions/confirm', auth: PUBLIC, params: PageParams, body: LinkTokenBody, response: SubscriptionConfirmed, status: 200, summary: 'Confirm an email subscription (the link of the confirmation mail)' });

/** Stop a subscription of any channel (the unsubscribe token of every mail, Telegram message and webhook POST; works any number of times) */
export const publicSubscriptionUnsubscribe = defineEndpoint({ ...NONE, id: 'public.subscription.unsubscribe', audited: false, idempotent: false, method: 'POST', path: '/public/v1/{page}/subscriptions/unsubscribe', auth: PUBLIC, params: PageParams, body: LinkTokenBody, response: SubscriptionStopped, status: 200, summary: 'Stop an email subscription (the link of every mail)' });

/**
 * The page of a verified custom domain (T-294; in the contract since T-295). Unknown, unverified and malformed names are the same 404
 * `not_found`. The path shares the shape `/{page}/...` with the page routes: a host always has a dot, so only `badge.svg` and
 * `feed.rss` of a page named `domains` look alike; those stay the page's (a server binds this route after the page routes).
 */
export const publicDomain = defineEndpoint({ ...NONE, id: 'public.domain', method: 'GET', path: '/public/v1/domains/{host}', auth: PUBLIC, params: DomainParams, response: DomainAnswer, summary: 'The page of a verified custom domain' });

export const endpoints = [publicStatus, publicComponents, publicIncidents, publicBadge, publicSubscribe, publicFeed, publicSubscriptionConfirm, publicSubscriptionUnsubscribe, publicDomain] as const;
