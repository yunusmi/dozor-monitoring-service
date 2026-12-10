// The public status API. The contract (@dozor/contracts/public) has the paths under `/public/v1`; the landing (apps/site content.ts)
// and mockup Q2 show `/api/public/v1`. Q-68 is open: PUBLIC_API_PREFIXES is the one place to choose; until it is answered both are
// served with the same handlers (the contract's ids for `/public/v1`, ids with the suffix `.api` for the other one).
// Every descriptor is the contract's: the paths, the RSS feed and confirm/unsubscribe since T-269, the page of a custom domain
// (`public.domain`, T-294) since T-295.
import type { Endpoint } from '@dozor/contracts/common';
import {
  publicBadge,
  publicComponents,
  publicDomain,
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
