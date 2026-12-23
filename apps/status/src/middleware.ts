// Every request: custom-domain routing (T-294), then the response headers of every page. The page runs no script at all (forms and
// links only), so the CSP forbids scripts outright; a later enhancement that adds one must loosen `script-src` on purpose.
// Custom domains: a request whose Host is not one of this app's own hosts (STATUS_OWN_HOSTS, PROVISIONAL Q-24/Q-67; lib/api.ts) is
// looked up in the public API (`GET /public/v1/domains/{host}`, verified domains only). Its `/`, `/subscribe`, `/subscription` and
// `/feed.rss` are served by the routes of that page (an Astro rewrite: `Astro.url` keeps the server's own origin); anything else, and
// any unknown or unverified host, is the 404 page. The Host is read from the request as the visitor sent it. X-Forwarded-Host is
// never read and `security.allowedDomains` stays unset, so no request header can choose the origin Astro builds URLs from (README).
// X-Forwarded-For is read only from a proxy listed in STATUS_TRUSTED_PROXIES (lib/visitor.ts), for the visitor address sent to the API.
import { defineMiddleware } from 'astro:middleware';
import { t } from './i18n';
import { apiBase, customHostPath, getDomainPage, markCustomHost, markRewritten, ownHosts, routeOfHost, wasRewritten } from './lib/api';
import { viewStateOf } from './lib/view-state';
import { normalizeAddress, trustedProxiesFromEnv, visitorAddressOf } from './lib/visitor';

// Check STATUS_API_URL when the server loads its middleware: a broken value is logged once here instead of hiding behind 503 pages.
try {
  apiBase();
} catch {
  // logged by apiBase; every page then answers 503 until the setting is fixed
}
// The same for STATUS_TRUSTED_PROXIES: a broken value is logged once at start (lib/visitor.ts) and no proxy is trusted.
trustedProxiesFromEnv();

/** Read once at start, like STATUS_API_URL; null: custom domains are off (no own host configured), every host as before. */
const OWN_HOSTS = ownHosts();

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy':
    "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
};

/** One year for exactly the host asked for: no includeSubDomains, no preload (infra/prod/caddy/Caddyfile says why). */
export const HSTS = 'max-age=31536000';
const MAX_PROTO_HEADER = 256;

interface TransportContext {
  readonly request: Request;
  readonly url: URL;
  readonly clientAddress: string;
}

/**
 * Did the visitor reach this server over HTTPS (T-435): its own URL is https, or the request came straight from a proxy listed in
 * STATUS_TRUSTED_PROXIES and that proxy's X-Forwarded-Proto (the right-most entry) says https. Astro never reads X-Forwarded-Proto
 * itself (`security.allowedDomains` stays unset), and a visitor's own X-Forwarded-Proto is never believed. Strict-Transport-Security
 * goes only to such a request: own hosts and verified custom domains alike, each for exactly its own name.
 */
export function viaHttps(context: TransportContext, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  if (context.url.protocol === 'https:') return true;
  const header = context.request.headers.get('x-forwarded-proto');
  if (header === null || header.length > MAX_PROTO_HEADER) return false;
  let peer: string | null;
  try {
    peer = normalizeAddress(context.clientAddress);
  } catch {
    // not known to the adapter: no proxy vouches for anything
    return false;
  }
  if (peer === null || !trustedProxiesFromEnv(env).trusts(peer)) return false;
  return header.slice(header.lastIndexOf(',') + 1).trim().toLowerCase() === 'https';
}

function withHeaders(response: Response, https: boolean): Response {
  const headers: Readonly<Record<string, string>> = https ? { ...SECURITY_HEADERS, 'strict-transport-security': HSTS } : SECURITY_HEADERS;
  for (const [name, value] of Object.entries(headers)) {
    // a page may set a stricter value itself (the subscription page: no referrer at all)
    if (!response.headers.has(name)) response.headers.set(name, value);
  }
  return response;
}

type Next = (rewrite?: string) => Promise<Response>;

interface RouteContext {
  readonly request: Request;
  readonly url: URL;
  readonly locals: object;
  readonly clientAddress: string;
  rewrite(payload: string): Promise<Response>;
}

/** The API could not say which page a host shows (and has no earlier answer): not cached, try again later. */
function unavailable(url: URL): Response {
  return new Response(t(viewStateOf(url).locale, 'error.text'), {
    status: 503,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function route(context: RouteContext, next: Next): Promise<Response> {
  // The second pass of a rewrite below (Astro 7 runs the middleware again): already routed, its path is the slug route.
  if (wasRewritten(context.locals)) return next();
  const host = routeOfHost(context.request.headers.get('host'), OWN_HOSTS);
  if (host.kind === 'own') return next();
  // Built assets, should the adapter ever pass them on (the standalone server answers them before any middleware).
  if (context.url.pathname.startsWith('/_astro/')) return next();
  if (host.kind === 'unknown') return next('/404');
  const found = await getDomainPage(host.host, visitorAddressOf(context));
  if (!found.ok) return found.status === 404 ? next('/404') : unavailable(context.url);
  const target = customHostPath(context.url.pathname, found.data.page);
  if (target === null) return next('/404');
  markCustomHost(context.locals, found.data.page, host.host);
  if (target === context.url.pathname) return next();
  // A full rewrite, not `next(target)`: an endpoint (feed.rss.ts) reached through `next(target)` gets the params of the path that was
  // requested (Astro 7), so `/feed.rss` would arrive as the page `feed.rss`. The rewritten request passes this middleware again with
  // the same locals and goes on with `next()` at the top (routing it again would send `/` of a page named `subscribe` to its form).
  markRewritten(context.locals);
  return context.rewrite(`${target}${context.url.search}`);
}

export const onRequest = defineMiddleware(async (context, next) => {
  const response = await route(context, next);
  const https = viaHttps(context);
  try {
    return withHeaders(response, https);
  } catch {
    // immutable headers (Response.redirect): copy the response
    return withHeaders(new Response(response.body, response), https);
  }
});
