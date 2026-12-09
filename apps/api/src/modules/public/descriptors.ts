// The public status API. The contract (@dozor/contracts/public) has the paths under `/public/v1`; the landing (apps/site content.ts)
// and mockup Q2 show `/api/public/v1`. Q-68 is open: PUBLIC_API_PREFIXES is the one place to choose; until it is answered both are
// served with the same handlers (the contract's ids for `/public/v1`, ids with the suffix `.api` for the other one).
// The paths, the RSS feed and confirm/unsubscribe are the contract's (T-269). Still local (TODO-contract, T-295): the page of a custom
// domain (T-294), below.
import { z } from 'zod';
import { type Endpoint, NONE, PUBLIC, Slug, defineEndpoint, text } from '@dozor/contracts/common';
import {
  publicBadge,
  publicComponents,
  publicFeed,
  publicIncidents,
  publicStatus,
  publicSubscribe,
  publicSubscriptionConfirm,
  publicSubscriptionUnsubscribe,
} from '@dozor/contracts/public';

/** Q-68 (open): the prefixes the public API answers under. */
export const PUBLIC_API_PREFIXES = ['/public/v1', '/api/public/v1'] as const;
export type PublicPrefix = (typeof PUBLIC_API_PREFIXES)[number];

/** `{host}` of the domain look-up: a Host value as a browser sent it (a name of 253 letters, a final dot, a port); domains.ts reads it. */
export const DomainParams = z.strictObject({ host: text(260, 1) });
export const DomainAnswer = z.object({ page: Slug });

/**
 * The page a verified custom domain shows (apps/status routes a request by its Host). Unknown, unverified and malformed names are the
 * same 404. The path shares `/{page}/...` with the page routes: a host always has a dot, so of the page routes only `badge.svg` and
 * `feed.rss` of a page named `domains` could look alike; those stay the page's (the controller binds this route after the page
 * routes).
 */
const publicDomain = defineEndpoint({
  ...NONE,
  id: 'public.domain',
  method: 'GET',
  path: '/public/v1/domains/{host}',
  auth: PUBLIC,
  params: DomainParams,
  response: DomainAnswer,
  summary: 'The page of a verified custom domain',
});

const BASE = {
  status: publicStatus,
  components: publicComponents,
  incidents: publicIncidents,
  badge: publicBadge,
  feed: publicFeed,
  subscribe: publicSubscribe,
  confirm: publicSubscriptionConfirm,
  unsubscribe: publicSubscriptionUnsubscribe,
  domain: publicDomain,
};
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
    feed: under(BASE.feed, prefix),
    subscribe: under(BASE.subscribe, prefix),
    confirm: under(BASE.confirm, prefix),
    unsubscribe: under(BASE.unsubscribe, prefix),
    domain: under(BASE.domain, prefix),
  };
}
