// What every request of the public status API gets before the pipeline (an Express middleware of this module):
//  - CORS for any origin without credentials, so a status widget can be embedded in a customer app (T-093 review m6); a preflight
//    (OPTIONS) is answered here with 204;
//  - `Cache-Control: public, max-age=30` on reads (the CDN of API.md; an error keeps the `no-store` of the error filter);
//  - `Cross-Origin-Resource-Policy: cross-origin` instead of the foundation's `same-origin` (the badge is an <img> of other sites);
//  - the address window of SUBSCRIBE_LIMITS on POSTs (subscribe, confirm, unsubscribe), before anything is read;
//  - the RSS feed `/{page}/feed.rss`: ResponseContentType of the contracts has no RSS type (TODO-contract), so it is answered here
//    from the same 30 s snapshot, read only.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PageParams } from '@dozor/contracts/public';
import { ApiError, type ApiDatabase, type Logger, mapError, sendError } from '../../app/index.ts';
import { addressKey, type InFlightLimiter, type RateLimiter } from '../../app/rate-limit.ts';
import { buildIncidents, type FeedParams } from './feed.ts';
import type { PublicPrefix } from './descriptors.ts';
import type { PageReader, SnapshotCache } from './pages.ts';
import { renderRss } from './render.ts';
import { CORS } from './settings.ts';
import { PUBLIC_CACHE_SECONDS } from '@dozor/contracts/public';

interface EdgeRequest extends IncomingMessage {
  readonly ip?: string;
}

export interface EdgeDeps {
  readonly prefixes: readonly PublicPrefix[];
  readonly addressLimiter: RateLimiter;
  /**
   * The cap on RSS reads of one anonymous address at once (the key `anon:<address>` of the foundation's InFlightGate). The RSS route
   * is answered before Nest routing, so the gate of the pipeline never sees it. The foundation does not export its instance to modules
   * (app/ is not this task's): this is an InFlightLimiter of the same class and cap, for these requests only.
   */
  readonly inFlight: InFlightLimiter;
  readonly snapshots: SnapshotCache;
  readonly params: FeedParams;
  readonly database: ApiDatabase;
  readonly now: () => Date;
  readonly logger: Logger;
  /** Origin of the public pages (links in the feed), or null. */
  readonly publicUrl: string | null;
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
  const reader: PageReader = {
    lookup: (slug, fn) => deps.database.lookup('public', slug, fn),
    tenant: (orgId, fn) => deps.database.tenant(orgId, fn),
  };
  return (request, response, next) => {
    const rest = publicRest(request.url, deps.prefixes);
    if (rest === null) {
      next();
      return;
    }
    response.setHeader('access-control-allow-origin', CORS.allowOrigin);
    response.setHeader('cross-origin-resource-policy', 'cross-origin');
    response.setHeader('vary', 'Origin');
    const method = request.method ?? 'GET';
    if (method === 'OPTIONS') {
      response.setHeader('access-control-allow-methods', CORS.allowMethods);
      response.setHeader('access-control-allow-headers', CORS.allowHeaders);
      response.setHeader('access-control-max-age', String(CORS.maxAgeSeconds));
      response.statusCode = 204;
      response.end();
      return;
    }
    if (method === 'GET' || method === 'HEAD') response.setHeader('cache-control', `public, max-age=${String(PUBLIC_CACHE_SECONDS)}`);
    if (method === 'POST') {
      const retryAfter = deps.addressLimiter.hit(`status:${addressKey(request.ip ?? request.socket.remoteAddress)}`, deps.now().getTime());
      if (retryAfter !== null) {
        sendError(response, mapError(new ApiError('rate_limited', 'too many requests, try again later', { headers: { 'retry-after': String(retryAfter) } })));
        return;
      }
    }
    const rss = /^\/([^/]+)\/feed\.rss$/.exec(rest);
    if (rss === null || (method !== 'GET' && method !== 'HEAD')) {
      next();
      return;
    }
    const params = PageParams.safeParse({ page: rss[1] });
    if (!params.success) {
      sendError(response, mapError(new ApiError('not_found', 'no such status page')));
      return;
    }
    let release: () => void;
    try {
      release = deps.inFlight.acquire(`anon:${addressKey(request.ip ?? request.socket.remoteAddress)}`);
    } catch (error) {
      sendError(response, mapError(error));
      return;
    }
    const now = deps.now();
    deps.snapshots
      .get(reader, params.data.page, now)
      .finally(release)
      .then((snap) => {
        const link = deps.publicUrl === null ? null : `${deps.publicUrl}/${snap.page.slug}`;
        const body = renderRss({ title: snap.page.name, link, incidents: buildIncidents(snap.page, snap.rows, deps.params) }, now);
        response.statusCode = 200;
        response.setHeader('content-type', 'application/rss+xml; charset=utf-8');
        response.setHeader('content-length', String(Buffer.byteLength(body)));
        response.end(method === 'HEAD' ? undefined : body);
      })
      // One handler for a failed read and for a failure while answering: nothing may become an unhandled rejection. The error is
      // logged by the redacting logger, never with the request (its URL).
      .catch((error: unknown) => {
        const mapped = mapError(error);
        if (mapped.logged) deps.logger.error('public.rss_failed', error);
        try {
          sendError(response, mapped);
        } catch (failure) {
          deps.logger.error('public.rss_answer_failed', failure);
        }
      });
  };
}
