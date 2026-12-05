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

Language and theme live in the URL: `?lang=en` (Russian is the default), `?theme=light` (dark is the default). Every internal link and
form keeps them (`src/lib/view-state.ts`). All strings are i18n keys (`src/i18n/ru.ts`, `src/i18n/en.ts`, EN5 tone).

## GET never acts

Mail scanners and link previews open the links of a mail with GET. So `GET /<slug>/subscription?...` **never calls the API**: it
only shows a button. The button POSTs the token in the form body, and only that POST confirms or unsubscribes. The page sends
`Cache-Control: no-store`, `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`. A broken link never reaches the API: no
parameter, both parameters, an empty token, or a token longer than 300 characters. Tests: `src/app.test.ts`.

## Settings (`.env.example`; no secrets)

- `STATUS_API_URL` (PROVISIONAL, Q-24): origin of the API; default `http://localhost:3000`. Read at runtime from `process.env`, never
  sent to the browser.
- `STATUS_PUBLIC_URL` (PROVISIONAL, Q-24): public origin of this app, the same value the API uses for the mail links. Used for absolute
  addresses on the page (RSS); empty means the request's origin.
- `HOST`, `PORT`: the standalone server.

API reads are checked against the contract schemas and cached for 30 s per process (`src/lib/api.ts`). Writes are never cached and
pass the visitor's address on as `X-Forwarded-For`.

## Interim choices (open, Q-108 unless noted)

- Times are shown in UTC and labelled "UTC" (the API's days are UTC).
- The banner title prefix is the overall page state ("Частичный сбой: …"): an incident has no severity of its own.
- Maintenance days and banners are grey and quiet, not accent.
- At most 20 past incidents are listed (`PAST_INCIDENTS_SHOWN`).
- Uptime is cut, not rounded, to 2 decimals (99.999 shows as 99,99%).
- Subscription channels: Email and RSS only, because the API answers 422 for Telegram and Webhook. The selected component ids are
  always sent explicitly, because what `component_ids: []` means is undecided. If the component list cannot be loaded, `[]` is sent
  for the whole page.
- CSP `frame-ancestors 'none'`: the page cannot be embedded in an iframe.

## Known gaps

- **Custom domains (T-294)**: a request whose Host is a customer's domain is not routed yet. The public API has no lookup of a page by
  its domain, so every page is served at `/<slug>` on any host.
- **Page name (T-295)**: the public API publishes no page name, so the page shows its slug where C1 shows "Acme Status"
  (`src/lib/page-name.ts`).
- **Rate limits**: every visitor reaches the API from this server's address. The API's per-address subscribe limit is shared by all
  visitors until the API trusts `X-Forwarded-For` from this server (Q-24).
- **Contract gaps**: the confirm, unsubscribe and RSS paths are not in `@dozor/contracts/public` yet (TODO-contract in apps/api).
- Inter is not loaded (system fallback), as in apps/site.

## Tests

`pnpm --filter @dozor/status test`. `src/app.test.ts` builds the app with `astro.config.mjs` into `node_modules/.status-test-*`,
starts the standalone server against a stub API and drives it with plain HTTP. It takes about 30 s. The unit tests cover the page
model, the subscription flow, settings and the i18n dictionaries.
