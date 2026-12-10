# apps/status: public status page (T-091)

Astro 7 with `@astrojs/node` (standalone). Every page is rendered on the server from the public status API
(`@dozor/contracts/public`, `apps/api/src/modules/public`). The page ships **no JavaScript**: forms and links only. The CSP has
`default-src 'none'` and no script source, and a test checks that no `<script>` is shipped.
Handoff screens: C1 (`Dozor - продукт.dc.html`), Q1 (`Dozor - платформа.dc.html`), EN5 (`Dozor - English.dc.html`), light theme
(`Dozor - светлая тема.dc.html`).

## Run

```sh
pnpm --filter @dozor/status dev             # astro dev
pnpm --filter @dozor/status build           # dist/server/entry.mjs
HOST=127.0.0.1 PORT=4321 STATUS_API_URL=http://localhost:3000 node dist/server/entry.mjs
```

## Routes

| Path | What |
|---|---|
| `GET /<slug>` | C1: banners (open incidents with accent outline, running maintenance and "all operational" quiet), components with a 90-day bar, upcoming maintenance, past incidents, "Работает на Dozor". `Cache-Control: public, max-age=30`. |
| `GET /<slug>/subscribe` | Q1 form (email + components), `?via=rss` shows the feed address, `?sent=1` shows "check your inbox". |
| `POST /<slug>/subscribe` | Checks the form, calls `POST /public/v1/<slug>/subscribe` (double opt-in), then `303` to `?sent=1`; errors re-render the form. |
| `GET /<slug>/subscription?confirm=<t>` / `?unsubscribe=<t>` | The links of the subscription mail: only a button (see below). |
| `POST /<slug>/subscription` | The button: `action` + `token` in the body, then the API's `/subscriptions/confirm` or `/subscriptions/unsubscribe`. |
| `GET /<slug>/feed.rss` | The API's RSS feed served through this app, so visitors never need the API's address. |
| `/`, unknown paths | 404 page. |

### Custom domains (T-294)

A customer points its own name at this server (CNAME, Q-67) and proves it in the editor. `src/middleware.ts` sorts every request by
its `Host` header (`routeOfHost` in `src/lib/api.ts`):

- **Own host** (`STATUS_OWN_HOSTS`, an IP address, `localhost`, no Host): the routes above, unchanged.
- **Another well-formed name**: looked up with `GET /public/v1/domains/{host}` (verified domains only). Answers and 404s are kept
  for 30 s, but **never served stale**: a domain can change hands (one company unverifies it, another verifies it), so an old answer
  of a failing API could show one company's page on another's domain. On the host of page `acme`, `/`, `/subscribe`, `/subscription`
  and `/feed.rss` show `/acme`, `/acme/subscribe`, `/acme/subscription` and `/acme/feed.rss` (an Astro rewrite; `?lang=`/`?theme=`
  kept; the rewritten pass is marked in `Astro.locals` and not routed again, so a page named `subscribe` still shows at `/`). The
  page's own `/acme/...` paths are served there too; any other path or another page's slug is the 404 page. Links on that host carry
  no slug (`pagePath`). The RSS address on the subscribe page is `https://<verified domain>/feed.rss` (`pageUrl`, built from the name
  the API confirmed): it assumes custom domains are served over TLS (Q-67).
- **Unknown or unverified name, or a malformed Host**: the 404 page (`public, max-age=30`); a malformed Host never reaches the API.
- **The API fails** and there is no answer younger than 30 s: 503 `no-store`.

Only the `Host` header is read. `X-Forwarded-Host` never is, and `security.allowedDomains` stays unset, so no request header can
change `Astro.url`, the origin check or the trust of `X-Forwarded-For` (see "Forms, origins and proxies"). **The proxy or CDN in front
must pass the visitor's `Host` through unchanged** (nginx `proxy_set_header Host $host`); a proxy that sends its own Host and moves the
original into `X-Forwarded-Host` makes every custom domain a 404 until a trusted-proxy setting exists here (Q-24). A CDN must key its
cache by Host. TLS certificates for customer names are not handled here (Q-67).

Language and theme live in the URL: `?lang=en` (Russian is the default), `?theme=light` (dark is the default). Every internal link and
form keeps them (`src/lib/view-state.ts`). All strings are i18n keys (`src/i18n/ru.ts`, `src/i18n/en.ts`, EN5 tone).

## GET never acts

Mail scanners and link previews open the links of a mail with GET. So `GET /<slug>/subscription?...` **never confirms or
unsubscribes**: it only shows a button (the one API read it may make is the public status answer, for the page name, through the
read cache). The button POSTs the token in the form body, and only that POST confirms or unsubscribes. The page sends
`Cache-Control: no-store`, `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`. A broken link never reaches the API: no
parameter, both parameters, an empty token, or a token longer than 300 characters. Tests: `src/app.test.ts`.

## Settings (`.env.example`; no secrets)

- `STATUS_API_URL` (PROVISIONAL, Q-24): origin of the API; default `http://localhost:3000`. Read at runtime from `process.env`, never
  sent to the browser. A broken value is logged once when the server loads its middleware (`[status] configuration error: ...`),
  then every page answers 503.
- `STATUS_PUBLIC_URL` (PROVISIONAL, Q-24): public origin of this app, the same value the API uses for the mail links. Used for the
  absolute RSS address on the subscribe page. If it is empty, the page prints a relative path. The request's own origin is never
  printed: without `security.allowedDomains` Astro builds `Astro.url` from the server's address (localhost behind a proxy). Set it in
  production.
- `STATUS_OWN_HOSTS` (PROVISIONAL, Q-24/Q-67): the hosts of this app itself, comma separated names (a port or a final dot is
  ignored). Empty: the host of `STATUS_PUBLIC_URL`. Both empty: custom domains are off and every host serves `/<slug>` as before.
  Any other host is treated as a customer's domain (above). Read once at start; an entry that is not a host name is logged once
  (`[status] configuration error`) and ignored.
- `HOST`, `PORT`: the standalone server.
- `DOZOR_TEST_READ_TTL_MS`: test hook. It is honoured only when `VITEST` is set, and can only shorten the read cache (1..30000 ms).
  Production can never shorten the cache, the 404 time or the back-off.

## API budget, caching and stale data

Every visitor of every page reaches the API from this server's address. The API limits each address to 1200 requests a minute and
16 at once (`apps/api/src/app/rate-limit.ts`), so **production must list this server in the API's `TRUSTED_PROXIES` (Q-24)**.
Otherwise all visitors share one bucket, and the per-address subscribe limit too. Every read and write passes an address on as
`X-Forwarded-For`, and the API reads it only from a trusted proxy. That address is the socket address Astro reports, not a header the
visitor sent. **Behind a TLS proxy or a CDN, that socket address is the proxy's**, so the API still sees one address for all visitors.
Then the proxy must pass the visitor's address through, and this server must take it from that proxy only (a trusted-proxy setting
here, not done yet). Until then all visitors share one API budget.

The read cache (`ReadCache` in `src/lib/api.ts`, per process):

- A good answer is fresh for 30 s (the contract). An unknown page (404) is cached for 30 s too, in a bounded map of its own
  (2000 entries), so made-up names can never push out a good answer or its stale fallback. The page reads the status first and the
  components and incidents only when the page exists, so a made-up name costs one API read. The 404 page itself is `public, max-age=30` for the CDN.
- Parallel misses of one path share one API request.
- When a refresh fails (network, 5xx or 429), the last good answer is served for up to 10 minutes (`STALE_MS`), with the notice
  "Данные могут запаздывать". The next attempt waits another 30 s. A 400 or 404 is never covered by stale data.
  Custom-domain look-ups are the exception: they are never served stale (see "Custom domains").
- A page built from stale data, or with a part that failed (components or history), is `public, max-age=5`. A whole, fresh page is
  `max-age=30`. An API failure with no snapshot gives 503 `no-store`.
- Feeds have their own cache of 50 entries. A feed is cut off while it streams once it passes 2 MB.
- `peek` answers what is known without a request (a fresh answer, a 404, or a failure of the last 30 s): the subscribe and
  subscription pages take the page name from it (`headerName`), so they never retry a status read that just failed.

## Page name (T-295)

The header, the `<title>`, the meta description and the hidden `<h1>` show the page name of the public status answer (`name`,
1..120 characters of customer text). They show the slug when the answer has none (an older API, a name the API cannot show), when the
page is not found, or when the status cannot be read (`src/lib/page-name.ts`). The name is only ever printed through `{}` and
attribute values, which Astro escapes; never `set:html`. The header mark is the first grapheme (a whole emoji or accented letter).

## Forms, origins and proxies

- Astro refuses cross-site form POSTs (403; `security.checkOrigin`). It trusts `Sec-Fetch-Site`, which current browsers send. Only
  when that header is missing does it compare `Origin` with `Astro.url`. Behind a TLS-terminating proxy that URL is the internal
  `http://localhost...`, so an old browser without `Sec-Fetch-Site` (Safari before 16.4) gets a 403 on the forms, on our own host and
  on custom domains alike.
- `security.allowedDomains` would fix that, but it is deliberately unset (T-294): with it Astro starts to read `X-Forwarded-Host` and
  `X-Forwarded-Proto` and trusts `X-Forwarded-For`. Setting it needs a proxy that **overwrites** these headers, never passes on what
  the client sent, and a list of only our own hosts and the verified domains; otherwise a visitor could choose the page's origin.
  Custom domains do not need it: the middleware reads the `Host` header itself and never lets it shape a URL.

## Interim choices (open, Q-108 unless noted)

- Times are shown in UTC and labelled "UTC" (the API's days are UTC).
- The banner title prefix is the overall page state ("Частичный сбой: …"): an incident has no severity of its own.
- Maintenance days and banners are grey and quiet, not accent.
- At most 20 past incidents are listed (`PAST_INCIDENTS_SHOWN`).
- Uptime is cut, not rounded, to 2 decimals (99.999 shows as 99,99%).
- Subscription channels: Email and RSS only, because the API answers 422 for Telegram and Webhook. The selected component ids are
  always sent explicitly, because what `component_ids: []` means is undecided. If the component list cannot be loaded, the posted ids
  that look like uuids (at most 100) are sent and the API checks them. If none were posted, the form answers 503. `[]` is sent only
  for a page without components.
- CSP `frame-ancestors 'none'`: the page cannot be embedded in an iframe.

## Known gaps

- **Custom domains**: a proxy that does not pass the visitor's Host through breaks them (above); the CNAME itself is not checked and
  certificates are not issued here (Q-67); a domain changed in the editor can be served for up to 30 s more (the caches of the API and
  of this app); the `https://` of the RSS address assumes TLS on custom domains (Q-67).
- **Rate limits**: until this server is in the API's `TRUSTED_PROXIES` (Q-24), all visitors share one API bucket (see above).
- **Old browsers behind a proxy**: form POSTs without `Sec-Fetch-Site` can get 403 (`allowedDomains` stays unset, see above).
- Inter is not loaded (system fallback), as in apps/site.

## Tests

`pnpm --filter @dozor/status test`. `src/app.test.ts` builds the app with `astro.config.mjs` into `node_modules/.status-test-*`,
starts the standalone server against a stub API and drives it with plain HTTP. It takes about 30 s. The unit tests cover the page
model, the subscription flow, the read cache (stale, 404, coalescing, feed cap), settings and the i18n dictionaries.
`src/custom-domain.test.ts` builds the app once more and drives it with explicit Host headers (own host, verified, unknown and
malformed hosts, a forged `X-Forwarded-Host`, slug-less links), plus unit tests of the routing helpers.
