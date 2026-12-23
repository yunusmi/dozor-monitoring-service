# public: the public status API (T-090, custom domains T-294, page name T-295)

No token, no cookie. Served under every prefix of `PUBLIC_API_PREFIXES` (descriptors.ts): `/public/v1` (the contract, API.md) and
`/api/public/v1` (landing, mockup Q2) until Q-68 is answered.

| Path (after the prefix) | What |
|---|---|
| `GET /{page}/status`, `/components`, `/incidents`, `/badge.svg` | contract `@dozor/contracts/public` |
| `GET /{page}/feed.rss` | RSS 2.0 of the published updates (`public.feed`, `application/rss+xml`; a controller route since T-269) |
| `POST /{page}/subscribe` | 202; email: double opt-in mail; rss: nothing stored; telegram: `confirm_url` (t.me link of the shared bot, T-381); webhook: a signed confirmation POST to the URL (T-381) |
| `POST /{page}/subscriptions/confirm {token}` | `public.subscription.confirm`; confirms (link of the mail, expires after `CONFIRM_TTL_SECONDS`) |
| `POST /{page}/subscriptions/unsubscribe {token}` | `public.subscription.unsubscribe`; stops, any number of times |
| `GET /domains/{host}` | `public.domain` (contract since T-295); `{page: <slug>}` of a verified custom domain, for apps/status to route by Host |

- What leaves (feed.ts): the page name in the status answer (T-295, `publicPageName`: cut to 120 UTF-16 units, left out when what is left
  is blank to the contract, e.g. a no-break space the column check lets through; the client then shows the slug), components (their page ids, names, state, daily uptime), updates written for the page, maintenance of the
  page's services. Incidents and maintenance get opaque ids (`publicId`; `PublicId` of the contract says so); titles are the names of the touched components
  (`FEED_PARAMS.incidentTitle`); no check, service, member or company id, no check detail. There is no database role limited to
  published data: the page is found through the `lookup_public` RLS policy, the rest is read in a tenant scope and projected here.
- Cache: one snapshot per page for 30 s per process (pages.ts), `Cache-Control: public, max-age=30` for the CDN. Parallel misses
  of one slug share one read; a failed read is not kept; the editor's PATCH drops the page's snapshot in its own process (a renamed
  page answers its new name at once there, elsewhere within 30 s, like the rest of the answer). No ETag (Express etag is off).
- RSS is a route of the controller (T-269; before, the edge answered it with its own in-flight cap): the foundation's gates and the
  request scopes apply as to the other reads, the edge only adds CORS and the cache header.
- Text fields are cut by characters to the contract's UTF-16 bounds (`fit`, rows.ts): Postgres bounds text by code points. CORS: any origin,
  no credentials, reads only (GET, HEAD; T-435): a preflight for GET or HEAD is answered with them, a preflight for POST gets no CORS
  header and a POST answer no allow-origin, so no other site's page can send subscribe requests through its visitors' browsers (the
  status app posts from its server) (edge.ts). `Cross-Origin-Resource-Policy: cross-origin` on these paths only.
- Subscriptions: the mail goes after the COMMIT (`ctx.afterCommit`). Links (links.ts, format v2 since T-270) are checked against
  hashes stored for the subscriber (migration 0004-12: `subscribers.confirm_hash` + `confirm_issued_at`, rows of `unsubscribe_links`),
  never against a key, and
  name the company, page and subscriber: the page is found by its ids, not by the slug of the path, so links outlive a change of
  STATUS_LINK_KEYS and a rename of the slug. Only SHA-256 hashes are stored, compared in constant time; each purpose has its own
  column. The confirmation link is random and only the newest one of a pending address confirms (an older one answers token_invalid);
  it expires after `CONFIRM_TTL_SECONDS` and a stop clears it. The unsubscribe link is an HMAC of the ids under the first key of
  STATUS_LINK_KEYS, the same in every mail (the worker makes it too); its hash is stored before the mail leaves, one row per first key,
  the newest 8 kept (`UNSUBSCRIBE_HASHES`, `KEEP_UNSUBSCRIBE_HASH`), so a link keeps working after its key is taken out of the list. A stop keeps the first stop
  time (any number of times, the same answer); a v2 link of a subscriber that is gone answers token_invalid. Links of mails sent
  before T-270 (v1, signed and not stored) are still read with every key of STATUS_LINK_KEYS and found by the slug of their path:
  they work while their key is listed. A confirmed subscriber asking again gets the same 202 and the manage mail (T-271: its unsubscribe link and the
  page; the choice of components does not change), so the answer and the number of mails are the same for every address. A stop voids
  older confirm links. Update and maintenance mails are the worker's (apps/worker/src/notifier/status, signing the same unsubscribe links).
  Limits (`SUBSCRIBE_LIMITS`): POSTs per address (IPv6 /64) at the edge, subscriptions per email address (hashed) in the handler.
- Subscribers per page (T-274, `SUBSCRIBERS_PER_PAGE`, PLACEHOLDER 10 000; module option `subscribersPerPage`): only a confirmed,
  not stopped row holds a place. A full page answers 409 `limit_reached` to EVERY email subscribe request, also from a subscribed
  address; nothing is written and no mail goes. Unconfirmed requests are not counted, so whether an address has a row never changes
  the answer to it or to the next request (no enumeration), and requests nobody confirms cannot fill a page. The place is taken at
  the confirm: a confirm of an unconfirmed or stopped row is refused the same way when the page is full (a confirmed row confirms
  again freely). Subscribe and confirm lock the page row NO KEY UPDATE before counting (order: company KEY SHARE, page, subscriber,
  as the worker's fan-out), so parallel confirms at the cap never pass it. RSS stores nothing and takes no place.
- Settings (PROVISIONAL names, Q-24): `STATUS_LINK_KEYS` (at most 4 keys, comma separated, each the canonical base64 of >= 32
  random bytes, `openssl rand -base64 32`: a non-canonical spelling or a weak key such as a typed password is refused at start, the
  rules of the keyring, T-435; the first makes the unsubscribe links, all read v1 links; a v2 link needs no key to be checked),
  `STATUS_PUBLIC_URL` (origin of apps/status; links are `<origin>/<slug>/subscription?confirm=` / `?unsubscribe=`, the page there POSTs
  the token), SMTP of the auth settings. Without any of them an email subscription answers 503 `unavailable`. The mails leave through
  the one SMTP mailer of the process (`modules/mail`, T-251), shared with sign-in and closed at shutdown.
- Share of the mailer (T-439, mail.ts `SmtpSubscriptionMailer`, settings.ts): the limits above bound one requester, these bound all of
  them in one process. Confirm and manage letters together: at most `SUBSCRIPTION_MAIL_LIMITS.slots` (PLACEHOLDER 1, was 2 before
  T-446) of the `PROCESS_MAILER_SLOTS` (8, the `maxConcurrentSends` of modules/mail, defined only in mail/mailer.ts) are being sent at
  once; `STATUS_MAIL_SLOTS` may set 1 to `MAX_SUBSCRIPTION_MAIL_SLOTS` (4). What is enforced (review B1, T-446): at start
  (`processPublicSettings` in module.ts, with or without SMTP, and again by the alerting module, `processChannelTestMailSlots`)
  STATUS_MAIL_SLOTS + AUTH_MAIL_UNCONFIRMED_SLOTS + AUTH_MAIL_ACCOUNT_SLOTS (the lanes of sign-in, T-434) + CHANNEL_TEST_MAIL_SLOTS (the
  test letters of alerting e-mail channels, alerting/channel-test.ts `CHANNEL_TEST_MAIL`, 1..4) must be at most 8, else the process
  refuses to start naming the four variables (mail/mailer.ts `checkMailerShares`); with the defaults 1 + 2 + 4 + 1 = 8, so raising one
  share needs lowering another (an explicit `STATUS_MAIL_SLOTS=2` with the other defaults now refuses). Then neither subscription mail
  nor channel tests take a send the lanes of sign-in (codes, resets) count on, and the mailer never refuses a letter of any of them as
  `busy`. Why this share went down rather than a lane of sign-in: it is the only one with a queue behind it (below), so a burst is
  delayed, not lost. A channel test holds one send for all its letters (they go one after the other), waits for one within its own
  10 s, and otherwise answers "other test letters are being sent right now: try again later" without taking its cooldown. At most
  `SUBSCRIPTION_MAIL_LIMITS.perHour` (PLACEHOLDER 300, `STATUS_MAIL_PER_HOUR`, 1..100 000) letters per hour (a fixed window), counted
  when a letter gets a slot or a queue place. A letter without a free slot waits in a queue of `MAIL_QUEUE` (16) for at most
  `QUEUE_WAIT_MS` (60 s; older ones are dropped when their turn comes, never sent late): a burst of real subscribers is a few letters
  and a send takes seconds, so dropping at once would lose real letters, while the bounds keep the memory and the delay small. A full
  queue drops the letter (`busy`, the budget is not spent), over the budget it is dropped too (`budget`). The answer never changes
  (202 left before the mail, the same for every address). Drops are logged as `status.subscription_mail_dropped {reason, dropped}`,
  per reason at most once per minute with the count since the last line (a count after the last line of a quiet period is only
  logged at the next drop); never an address, a page or a link. The variables are read with the settings at start (a wrong value
  refuses to start: digits only, within the bounds, also without SMTP); settings made by hand without `mailLimits` (tests) get
  `SUBSCRIPTION_MAIL_LIMITS`; the same defaults in every NODE_ENV (the address limit keeps a stand far below 300).
  Per process like every limit here: N processes send N times the budget.

- Telegram (T-381, telegram.ts; private chats with the shared bot of T-372 only, no groups in v1). `value` is optional and ignored.
  The subscribe request writes a pending row (`value = 'pending:<id>'`, unconfirmed, it holds no place) with the hash of a one-time
  code (format 0x41: company and subscriber ids and 12 random bytes, 60 base64url characters, only its SHA-256 is stored in
  `confirm_hash`) and answers `{accepted: true, confirm_url: 'https://t.me/<bot>?start=<code>'}` (`storeResponse: false`: the code
  is never kept by the idempotency store). Pending rows of the page older than `TELEGRAM_CONFIRM_TTL_SECONDS` (INTERIM 600) are
  deleted at the next Telegram request of the page. The bot's webhook (modules/telegram) hands `/start <code>` to `StatusTelegram`
  before the account link of T-372 and T-425: an update not on the shared bot or a code not of this format is left to the link flow
  (`ignored`); a group, a channel, a bot sender, a forwarded post or a chat that is not its sender is refused silently; per chat
  `SUBSCRIBE_LIMITS.telegramChat` (PLACEHOLDER 5/h). Then, in the company's scope and the same lock order as an address: the pending
  row FOR UPDATE with its hash checked again, the expiry (refused at it), the page's subscriptions switch, the chosen components that
  are still on the page (locked KEY SHARE; removed ones dropped, and when none is left the chat is told `changed` and nothing is
  written, never widened to the whole page: review I-4), the cap (`full`); the chat's
  own row is inserted or confirmed again with the pending row's components, and the pending row deleted (dozor_app may not change
  `value`). The answer in the chat names the page (control and bidi characters dropped, 40 code points) in RU or EN by the user's
  language, within the 200 characters of the webhook answer; it carries no unsubscribe link (every update does). Mail links never
  confirm a Telegram row (`confirmV2` skips them).
- Webhook (T-381): `value` is an http(s) URL without credentials, its fragment dropped, its host lower case without final dots (the
  stored URL and the limit key alike), at most `MAX_URL_LENGTH`; the worker decides which schemes, addresses and ports it really calls
  (its SSRF policy: resolved addresses, no redirects followed). Limits (review I-1, both PLACEHOLDER, keys hashed): per page and host
  `SUBSCRIBE_LIMITS.webhookHost` (10/h), checked first, so one page's flood never locks a shared host (a hook service) out of the
  other pages; then per host on all pages `webhookHostAll` (100/h), the ceiling of what all pages together may ask of one host.
  Subdomains are separate hosts (no public suffix list). The row is kept like an address's; a pending or stopped one gets
  a new `confirm_hash` and `confirm_issued_at` and an outbox row `status_email` with subject `webhook_confirm` in the same
  transaction; a confirmed one gets `webhook_manage`. The confirmation token is an HMAC of the ids and the issue time under the first
  key of STATUS_LINK_KEYS (`webhookConfirmLink`), so neither it nor the signing secret is stored or put into the outbox; the worker
  makes both again. The receiver confirms by POSTing the token to `/subscriptions/confirm` (or opening its `url`). The signing secret
  is per subscriber and confirming request, derived from the keyring (`statusWebhookSecret`, label `dozor/v1/mac/status-webhook`) and
  the `confirm_issued_at` the confirm leaves on the row (review I-2): a stop clears it and a new request sets another, so a URL
  subscribed again gets a new secret and the old one stops verifying. A confirmed URL asking again gets its current secret again
  (`subscription.active`); accepted (review I-3): it is sent only to the subscribed URL itself, which already holds it.
- Telegram and webhook rows hold a place of `SUBSCRIBERS_PER_PAGE` like an address once confirmed; a full page answers 409 to them too.

- Custom domain (domains.ts): `{host}` is a Host value as a browser sent it; it is lower-cased, its port and final dot dropped, then
  checked with the name rules of the domains module (`parseDomain`, DOMAIN_RULES: no address, no single label, no special-use name,
  no unicode until Q-67). Only a row with `domain_verified_at` answers, found through `lookup_public` (no tenant scope). Unknown,
  unverified and refused names are one 404 `not_found`; a value over 260 characters or with control characters is 400 (schema).
  Cache: an answer per host for 30 s per process, misses not kept, parallel misses share one read; a domain changed in the editor
  can answer for up to 30 s more in a process that has it (no eviction hook yet). `Cache-Control: public, max-age=30` like the others.
  The path shares its shape with `/{page}/badge.svg` and `/{page}/feed.rss` of a page named `domains`: those stay the page's (the
  controller binds this route last; a database test pins it for the badge and the feed). Routing (the CNAME) is not checked (Q-67).

- Days (T-274, days.ts): the daily bars are calendar dates of `FEED_PARAMS.dayZone`. A page has no time zone of its own (DATA_MODEL),
  so `company` (interim) takes the company's (`orgs.timezone`, set at sign-up, BUSINESS_LOGIC 1), UTC when it is missing or unknown
  to Intl; `utc` gives UTC days. The bounds (the first instant of each date, so 23 and 25 hour days at the clock changes, and a
  midnight the clock jumps over starts the day when it is first shown) are computed with Intl and handed to the database as instants;
  the hourly aggregates `check_results_1h` are cut by them with `width_bucket` (an hour counts to the day its start falls in: in a
  zone with a half-hour offset the hour across midnight is the day before's). `historyDays` days (1..90, MAX_UPTIME_DAYS), today last;
  published updates are read from the start of the first day.

Open parameters (one place each): Q-68 `PUBLIC_API_PREFIXES`; Q-33 `FEED_PARAMS.severityState`; `FEED_PARAMS.environments`
(production only), `incidentTitle`, `dayThresholds`, `maintenanceAheadDays`, `dayZone`; `SUBSCRIBE_LIMITS`; `SUBSCRIPTION_MAIL_LIMITS`
(T-439), `MAIL_QUEUE`, `QUEUE_WAIT_MS` (mail.ts); `CONFIRM_TTL_SECONDS`;
`SUBSCRIBERS_PER_PAGE`; `BADGE_LOOK`; `TELEGRAM_CONFIRM_TTL_SECONDS` (telegram.ts).

Known gaps: the cache and the limits are per process; unconfirmed subscriber rows stay in the table (they hold no place; only the
subscribe limits bound them; pending Telegram rows also go at the page's next Telegram request after their expiry). Public
subscriptions write no audit_log row (no actor). A webhook confirmation is cancelled by the worker when its first STATUS_LINK_KEYS
key differs from the API's. apps/status offers email and RSS only (Telegram and webhook forms are a follow-up).
