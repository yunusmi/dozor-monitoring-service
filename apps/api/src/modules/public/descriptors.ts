// The public status API. The contract (@dozor/contracts/public) has the paths under `/public/v1`; the landing (apps/site content.ts)
// and mockup Q2 show `/api/public/v1`. Q-68 is open: PUBLIC_API_PREFIXES is the one place to choose; until it is answered both are
// served with the same handlers (the contract's ids for `/public/v1`, ids with the suffix `.api` for the other one).
// TODO-contracts (move to packages/contracts/src/public):
//  - confirm and unsubscribe of an email subscription (double opt-in), below;
//  - RSS: ResponseContentType has no `application/rss+xml`, so the feed is served by a middleware (rss.ts), not by a descriptor.
import { z } from 'zod';
import { type Endpoint, NONE, PUBLIC, defineEndpoint, text } from '@dozor/contracts/common';
import { PageParams, publicBadge, publicComponents, publicIncidents, publicStatus, publicSubscribe } from '@dozor/contracts/public';

/** Q-68 (open): the prefixes the public API answers under. */
export const PUBLIC_API_PREFIXES = ['/public/v1', '/api/public/v1'] as const;
export type PublicPrefix = (typeof PUBLIC_API_PREFIXES)[number];

/** A link token of a subscription mail (links.ts): `v1.<payload>.<mac>`. */
export const LinkTokenBody = z.strictObject({ token: text(300, 1) });
export const ConfirmAnswer = z.object({ confirmed: z.literal(true) });
export const UnsubscribeAnswer = z.object({ unsubscribed: z.literal(true) });

const publicConfirm = defineEndpoint({
  ...NONE,
  id: 'public.subscription.confirm',
  audited: false,
  method: 'POST',
  path: '/public/v1/{page}/subscriptions/confirm',
  auth: PUBLIC,
  params: PageParams,
  body: LinkTokenBody,
  response: ConfirmAnswer,
  status: 200,
  idempotent: false,
  summary: 'Confirm an email subscription (the link of the confirmation mail)',
});

const publicUnsubscribe = defineEndpoint({
  ...NONE,
  id: 'public.subscription.unsubscribe',
  audited: false,
  method: 'POST',
  path: '/public/v1/{page}/subscriptions/unsubscribe',
  auth: PUBLIC,
  params: PageParams,
  body: LinkTokenBody,
  response: UnsubscribeAnswer,
  status: 200,
  idempotent: false,
  summary: 'Stop an email subscription (the link of every mail)',
});

const BASE = { status: publicStatus, components: publicComponents, incidents: publicIncidents, badge: publicBadge, subscribe: publicSubscribe, confirm: publicConfirm, unsubscribe: publicUnsubscribe };
type Base = typeof BASE;

/** The same endpoint under another prefix (its id gets a suffix, so both can be bound). */
function under<E extends Endpoint>(endpoint: E, prefix: PublicPrefix): E {
  if (prefix === '/public/v1') return endpoint;
  return { ...endpoint, id: `${endpoint.id}.api`, path: `${prefix}${endpoint.path.slice('/public/v1'.length)}` };
}

export type PublicSet = { readonly [K in keyof Base]: Base[K] };

export function publicSet(prefix: PublicPrefix): PublicSet {
  return {
    status: under(BASE.status, prefix),
    components: under(BASE.components, prefix),
    incidents: under(BASE.incidents, prefix),
    badge: under(BASE.badge, prefix),
    subscribe: under(BASE.subscribe, prefix),
    confirm: under(BASE.confirm, prefix),
    unsubscribe: under(BASE.unsubscribe, prefix),
  };
}
