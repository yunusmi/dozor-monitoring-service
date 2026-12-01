// Public status API: no token, cached by the CDN for 30 s. Every response here is shown to anonymous visitors.
import { z } from 'zod';
import { NONE, PUBLIC, Slug, StatusUpdateState, Timestamp, Uuid, defineEndpoint, list, text } from '../common/index.ts';

export const PUBLIC_CACHE_SECONDS = 30;
export const PageParams = z.strictObject({ page: Slug });

/** Overall state; the mapping from incident severity is an open question (Q-33). */
export const PUBLIC_STATES = ['operational', 'degraded', 'partial_outage', 'major_outage', 'maintenance'] as const;
export const PublicState = z.enum(PUBLIC_STATES);

export const PublicUpdate = z.object({ state: StatusUpdateState, message: text(4000), at: Timestamp });
export const PublicIncident = z.object({
  id: Uuid,
  title: text(300),
  state: StatusUpdateState,
  started_at: Timestamp,
  resolved_at: Timestamp.nullable(),
  updates: list(PublicUpdate, 200),
});
export const PublicMaintenance = z.object({ id: Uuid, title: text(200), starts_at: Timestamp, ends_at: Timestamp, message: text(4000) });
export const PublicStatus = z.object({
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
  name: text(120),
  state: PublicState,
  uptime_90d: z.number().min(0).max(100).nullable(),
  days: list(UptimeDay, MAX_UPTIME_DAYS),
});

export const SUBSCRIBER_TYPES = ['email', 'telegram', 'webhook', 'rss'] as const;
/** Double opt-in: the subscription is confirmed by a link sent to `value`. */
export const SubscribeRequest = z.strictObject({
  type: z.enum(SUBSCRIBER_TYPES),
  value: text(500, 1),
  component_ids: z.array(Uuid).max(100),
});
export const SubscribeAccepted = z.object({ accepted: z.literal(true) });

export const endpoints = [
  defineEndpoint({ ...NONE, id: 'public.status', method: 'GET', path: '/public/v1/{page}/status', auth: PUBLIC, params: PageParams, response: PublicStatus, summary: 'Overall state, open incidents, maintenance' }),
  defineEndpoint({ ...NONE, id: 'public.components', method: 'GET', path: '/public/v1/{page}/components', auth: PUBLIC, params: PageParams, response: list(PublicComponent, 100), summary: 'Components with 90-day uptime' }),
  defineEndpoint({ ...NONE, id: 'public.incidents', method: 'GET', path: '/public/v1/{page}/incidents', auth: PUBLIC, params: PageParams, response: list(PublicIncident, 100), summary: 'Incident history' }),
  defineEndpoint({ ...NONE, id: 'public.badge', method: 'GET', path: '/public/v1/{page}/badge.svg', auth: PUBLIC, params: PageParams, response: text(65_536), contentType: 'image/svg+xml', summary: 'SVG badge' }),
  defineEndpoint({ ...NONE, id: 'public.subscribe', method: 'POST', path: '/public/v1/{page}/subscribe', auth: PUBLIC, params: PageParams, body: SubscribeRequest, response: SubscribeAccepted, status: 202, summary: 'Subscribe to updates (double opt-in)' }),
] as const;
