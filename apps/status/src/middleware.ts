// Response headers of every page. The page runs no script at all (forms and links only), so the CSP forbids scripts outright; a
// later enhancement that adds one must loosen `script-src` on purpose.
// Custom domains (a request whose Host is a customer's domain) are NOT routed here yet: the public API has no lookup of a page by
// its domain (T-294). Every page is served at /<slug> on any host.
import { defineMiddleware } from 'astro:middleware';
import { apiBase } from './lib/api';

// Check STATUS_API_URL when the server loads its middleware: a broken value is logged once here instead of hiding behind 503 pages.
try {
  apiBase();
} catch {
  // logged by apiBase; every page then answers 503 until the setting is fixed
}

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy':
    "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
};

function withHeaders(response: Response): Response {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    // a page may set a stricter value itself (the subscription page: no referrer at all)
    if (!response.headers.has(name)) response.headers.set(name, value);
  }
  return response;
}

export const onRequest = defineMiddleware(async (_context, next) => {
  const response = await next();
  try {
    return withHeaders(response);
  } catch {
    // immutable headers (Response.redirect): copy the response
    return withHeaders(new Response(response.body, response));
  }
});
