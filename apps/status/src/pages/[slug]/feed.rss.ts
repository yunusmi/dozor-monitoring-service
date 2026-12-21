// RSS of a page, served from this origin (Q1 "RSS"): the API's feed passed through, so visitors never need the API's address.
import type { APIRoute } from 'astro';
import { PUBLIC_CACHE_SECONDS } from '@dozor/contracts/public';
import { getFeed, isSlug } from '../../lib/api';
import { visitorAddressOf } from '../../lib/visitor';

export const prerender = false;

export const GET: APIRoute = async (context) => {
  const slug = context.params['slug'];
  if (!isSlug(slug)) return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': `public, max-age=${PUBLIC_CACHE_SECONDS}` } });
  const feed = await getFeed(slug, visitorAddressOf(context));
  if (feed.ok) {
    const type = /^application\/(?:rss\+)?xml\b/i.test(feed.data.type) ? feed.data.type : 'application/rss+xml; charset=utf-8';
    return new Response(feed.data.body, { status: 200, headers: { 'content-type': type, 'cache-control': `public, max-age=${PUBLIC_CACHE_SECONDS}` } });
  }
  const status = feed.status === 404 ? 404 : 502;
  return new Response(status === 404 ? 'Not found' : 'Feed unavailable', {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': status === 404 ? `public, max-age=${PUBLIC_CACHE_SECONDS}` : 'no-store' },
  });
};
