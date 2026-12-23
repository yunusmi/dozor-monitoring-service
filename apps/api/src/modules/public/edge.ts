// What every request of the public status API gets before the pipeline (an Express middleware of this module):
//  - CORS for any origin without credentials, so a status widget can be embedded in a customer app (T-093 review m6), for reads
//    only (GET, HEAD; T-435): a preflight (OPTIONS) is answered here with 204, with the CORS headers only for a GET or HEAD;
//  - `Cache-Control: public, max-age=30` on reads (the CDN of API.md; an error keeps the `no-store` of the error filter);
//  - `Cross-Origin-Resource-Policy: cross-origin` instead of the foundation's `same-origin` (the badge is an <img> of other sites);
//  - the address window of SUBSCRIBE_LIMITS on POSTs (subscribe, confirm, unsubscribe), before anything is read.
// The RSS feed is a route of the controller since T-269 (the contract has `application/rss+xml`), behind the foundation's gates: it
// takes a slot of the one in-flight cap of the process (IN_FLIGHT) under the same key as every other route of the address (T-281).
// This middleware caps nothing in flight; a cap here would be a second one an address gets on top of the foundation's.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ApiError, mapError, sendError } from '../../app/index.ts';
import { addressKey, type RateLimiter } from '../../app/rate-limit.ts';
import type { PublicPrefix } from './descriptors.ts';
import { CORS, CORS_METHODS } from './settings.ts';
import { PUBLIC_CACHE_SECONDS } from '@dozor/contracts/public';

interface EdgeRequest extends IncomingMessage {
  readonly ip?: string;
}

export interface EdgeDeps {
  readonly prefixes: readonly PublicPrefix[];
  readonly addressLimiter: RateLimiter;
  readonly now: () => Date;
}

const MAX_URL = 2048;

/** The part after a public prefix, or null when the path is not of the public API. */
export function publicRest(url: string | undefined, prefixes: readonly PublicPrefix[]): string | null {
  if (url === undefined || url.length > MAX_URL) return null;
  const path = url.split('?')[0] ?? '';
  for (const prefix of prefixes) if (path.startsWith(`${prefix}/`)) return path.slice(prefix.length);
  return null;
}

export function edgeMiddleware(deps: EdgeDeps): (request: EdgeRequest, response: ServerResponse, next: () => void) => void {
  return (request, response, next) => {
    const rest = publicRest(request.url, deps.prefixes);
    if (rest === null) {
      next();
      return;
    }
    response.setHeader('cross-origin-resource-policy', 'cross-origin');
    response.setHeader('vary', 'Origin');
    const method = request.method ?? 'GET';
    if (method === 'OPTIONS') {
      // A preflight for GET or HEAD gets the CORS answer (it allows those two only); a preflight for any other method (POST above
      // all) gets no CORS header at all, and the browser does not send the request. An OPTIONS that is no preflight (no method asked
      // for) gets the read answer. The answer depends on the method asked for.
      response.setHeader('vary', 'Origin, Access-Control-Request-Method');
      const asked = request.headers['access-control-request-method'];
      if (asked === undefined || (typeof asked === 'string' && CORS_METHODS.has(asked))) {
        response.setHeader('access-control-allow-origin', CORS.allowOrigin);
        response.setHeader('access-control-allow-methods', CORS.allowMethods);
        response.setHeader('access-control-allow-headers', CORS.allowHeaders);
        response.setHeader('access-control-max-age', String(CORS.maxAgeSeconds));
      }
      response.statusCode = 204;
      response.end();
      return;
    }
    // Only a read is readable cross-origin: a POST answer carries no allow-origin, so a page of another site never learns its outcome.
    if (CORS_METHODS.has(method)) response.setHeader('access-control-allow-origin', CORS.allowOrigin);
    if (method === 'GET' || method === 'HEAD') response.setHeader('cache-control', `public, max-age=${String(PUBLIC_CACHE_SECONDS)}`);
    if (method === 'POST') {
      const retryAfter = deps.addressLimiter.hit(`status:${addressKey(request.ip ?? request.socket.remoteAddress)}`, deps.now().getTime());
      if (retryAfter !== null) {
        sendError(response, mapError(new ApiError('rate_limited', 'too many requests, try again later', { headers: { 'retry-after': String(retryAfter) } })));
        return;
      }
    }
    next();
  };
}
