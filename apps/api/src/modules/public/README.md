# public: the public status API (T-090, custom domains T-294)

No token, no cookie. Served under every prefix of `PUBLIC_API_PREFIXES` (descriptors.ts): `/public/v1` (the contract, API.md) and
`/api/public/v1` (landing, mockup Q2) until Q-68 is answered.

| Path (after the prefix) | What |
|---|---|
| `GET /{page}/status`, `/components`, `/incidents`, `/badge.svg` | contract `@dozor/contracts/public` |
| `GET /{page}/feed.rss` | RSS 2.0 of the published updates (edge.ts; TODO-contract: no RSS content type in the contracts) |
| `POST /{page}/subscribe` | 202; email: double opt-in mail; rss: nothing stored; telegram and webhook: 422 `unsupported` for now |
| `POST /{page}/subscriptions/confirm {token}` | TODO-contract; confirms (link of the mail, expires after `CONFIRM_TTL_SECONDS`) |
| `POST /{page}/subscriptions/unsubscribe {token}` | TODO-contract; stops, any number of times |
| `GET /domains/{host}` | TODO-contract (T-294); `{page: <slug>}` of a verified custom domain, for apps/status to route by Host |

- What leaves (feed.ts): components (their page ids, names, state, daily uptime), updates written for the page, maintenance of the
  page's services. Incidents and maintenance get opaque ids (`publicId`); titles are the names of the touched components
  (`FEED_PARAMS.incidentTitle`); no check, service, member or company id, no check detail. There is no database role limited to
  published data: the page is found through the `lookup_public` RLS policy, the rest is read in a tenant scope and projected here.
- Cache: one snapshot per page for 30 s per process (pages.ts), `Cache-Control: public, max-age=30` for the CDN. Parallel misses
  of one slug share one read; a failed read is not kept; the editor's PATCH drops the page's snapshot in its own process.
- RSS is answered before Nest routing, so the foundation's in-flight gate never sees it: the edge applies an InFlightLimiter of the
  same class, key (`anon:<address>`) and cap (CALLER_MAX_IN_FLIGHT). The foundation does not export its own instance to modules.
- Text fields are cut by characters to the contract's UTF-16 bounds (`fit`, rows.ts): Postgres bounds text by code points. CORS: any origin,
  no credentials, preflight answered (edge.ts). `Cross-Origin-Resource-Policy: cross-origin` on these paths only.
- Subscriptions: the mail goes after the COMMIT (`ctx.afterCommit`). Links are signed, not stored (links.ts; the subscribers table
  has no token column). A confirmed subscriber asking again gets the same 202 and the manage mail (T-271: its unsubscribe link and the
  page; the choice of components does not change), so the answer and the number of mails are the same for every address. A stop voids
  older confirm links. Update and maintenance mails are the worker's (apps/worker/src/notifier/status, signing the same unsubscribe links).
  Limits (`SUBSCRIBE_LIMITS`): POSTs per address (IPv6 /64) at the edge, subscriptions per email address (hashed) in the handler.
- Settings (PROVISIONAL names, Q-24): `STATUS_LINK_KEYS` (base64 keys >= 32 bytes, comma separated, the first signs),
  `STATUS_PUBLIC_URL` (origin of apps/status; links are `<origin>/<slug>/subscription?confirm=` / `?unsubscribe=`, the page there POSTs
  the token), SMTP of the auth settings. Without any of them an email subscription answers 503 `unavailable`.

- Custom domain (domains.ts): `{host}` is a Host value as a browser sent it; it is lower-cased, its port and final dot dropped, then
  checked with the name rules of the domains module (`parseDomain`, DOMAIN_RULES: no address, no single label, no special-use name,
  no unicode until Q-67). Only a row with `domain_verified_at` answers, found through `lookup_public` (no tenant scope). Unknown,
  unverified and refused names are one 404 `not_found`; a value over 260 characters or with control characters is 400 (schema).
  Cache: an answer per host for 30 s per process, misses not kept, parallel misses share one read; a domain changed in the editor
  can answer for up to 30 s more in a process that has it (no eviction hook yet). `Cache-Control: public, max-age=30` like the others.
  The path shares its shape with `/{page}/badge.svg` and `/{page}/feed.rss` of a page named `domains`: those stay the page's (the
  RSS edge answers first, the controller binds this route last; a database test pins it). Routing (the CNAME) is not checked (Q-67).

Open parameters (one place each): Q-68 `PUBLIC_API_PREFIXES`; Q-33 `FEED_PARAMS.severityState`; `FEED_PARAMS.environments`
(production only), `incidentTitle`, `dayThresholds`, `maintenanceAheadDays`; `SUBSCRIBE_LIMITS`; `CONFIRM_TTL_SECONDS`; `BADGE_LOOK`.

Known gaps: days are UTC (`uptime_daily`), not the page time zone; the cache and the limits are per process; the RSS route reads the
database from a middleware (no pipeline transaction), read only.
