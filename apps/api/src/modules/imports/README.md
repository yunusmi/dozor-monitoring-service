# Imports module (T-084)

`POST /api/v1/imports/{grafana|uptime-kuma|prometheus|pagerduty}` (dry run) and `.../apply` (API.md line 79, Q3). Body `{url?, token?, file?}`:
an uploaded export (`file`) or a running system (`url` + `token`). Admins and owners only (`imports.manage`, reach company).

## How it works

| Step | Where |
|---|---|
| bounded JSON reader of an export (length, depth, values, string length, number-like strings before `JSON.parse`; own data only, no prototype keys) | `json.ts`, `limits.ts` |
| parsers: what is found, planned and skipped with a reason | `kuma.ts`, `prometheus.ts`, `grafana.ts` (+ `promql.ts`), `pagerduty.ts`, `sources.ts` |
| URL fetch: https only, address checked by `guardedAddress` of the checks module (cloud policy, every DNS answer, no second resolution), no redirects, byte limit, time-out | `fetch.ts` |
| creation through the create handlers of services, checks, schedules and policies (all their rules, limits and audit entries) | `engine.ts`, `oncall.ts`, `calls.ts` |
| routes; URL imports in the three steps of `app/probe-steps.ts` (fetch outside any transaction) | `imports.controller.ts` |

- One planned service with its checks (or one schedule, one policy) is one savepoint: created whole or skipped with the reason of the
  owning module (a name taken, `limit_reached`, `domain_not_verified`, an address rule...). Other errors fail the request.
- A dry run runs exactly the apply inside a savepoint that is always rolled back: the preview is what an apply would do now.
- Apply reads the export again (a file is sent again, a URL is fetched again); nothing of a preview is trusted.
- Re-applying the same export creates nothing new: services, schedules and escalation policies whose name the company already has are
  skipped with a reason (the on-call names are read with the company row held; a service name taken by a concurrent import is caught
  at the unique index and skipped too). An `Idempotency-Key` replays the answer.
- Any other error (a fault, not a refusal) fails the request and rolls the whole import back.
- One import (dry run or apply, the judging part of a URL import) runs per company and per caller at once, four per process; another
  one gets 429 `rate_limited` (no queue). The slot lives in the memory of ONE process (`ProbeSlots`) and is released when the work
  ends, just before the COMMIT of its transaction (see Gaps).
- After a fetch, step 3 reads the member again in its own transaction (`calls.ts memberNow`) and hands that one to the create handlers,
  with the after-commit callbacks of step 3; an uploaded file uses the member and callbacks of its request.
- A token must be printable ASCII (it is sent in a header); anything else is `validation_failed` at `body.token` before any fetch.
- The token goes only into the header of the fetch; it is not stored, logged, audited or answered. The audit of an apply holds the
  source, the host of the URL and counts, never names or values of the export.
- The token is not in the `Idempotency-Key` request hash either: its value is hashed as a fixed marker (`app/idempotency.ts`
  `UNHASHED_BODY_FIELDS`, both imports routes), so the stored hash (a bare SHA-256 kept at least 24 h, T-173 keys it) cannot be
  searched with a list of tokens. The same key with the same request and another token is the same request: the stored answer is
  replayed and the new token is not used (the key belongs to one caller of one company). A request that failed (a refused token)
  leaves no key, so the same key with a corrected token runs. Whether a token was sent still counts (with and without is a conflict).
- Errors never quote the export: a refused file gets one of a fixed set of messages at `body.file`; a refused, unknown or silent
  address is one answer (`target_blocked`, `body.url`).
- A source that answered at least one request and then ran out of time (a request over 10 s, or the whole fetch over 25 s: a large
  PagerDuty account is read in many requests) is `unavailable` (503) at `body.url`, "the source answered too slowly...", not
  `target_blocked`: it passed the address policy and answered, so this says nothing about the network. A time-out before any answer
  is still `target_blocked`.

## Product decisions (parameters, owner may change them)

| Decision | Where |
|---|---|
| Target environment: the production environment (Q3 mockup "Перенести в production"; the contract has no environment field) | `engine.ts targetEnvironment` |
| Imported checks run from `fra` + `hel` (as the onboarding's first checks), confirmed by one location (`min_locations: 1`, the contract default since T-423, Q-20: one probe location in v1; T-428) | `model.ts IMPORT_RUN_FROM`, `IMPORT_MIN_LOCATIONS` |
| Intervals clamped to 30 s..1 day; time-outs into the interval; probe intervals from PromQL are 60 s; thresholds of rules are not taken over | `model.ts`, `promql.ts` |
| Uptime Kuma: one monitor = one service + one check; http/port/dns only; paused, inverted, TLS-ignoring, keyword/JSON-query, header/body/credential, push, ping, group, database and other monitors skipped; notifications and proxies skipped | `kuma.ts` |
| Prometheus/Grafana: only blackbox probes named by an exact `instance`/`target` matcher become checks (one service per origin, one HTTP check per path; an SSL rule rides on the HTTP check of its https host); everything else stays in the source; recording rules and scrape targets are counted in one skip entry each | `promql.ts`, `prometheus.ts`, `grafana.ts` |
| PagerDuty: a service becomes a service of type `server` without address or check; only one-layer, unrestricted, whole-day schedules; policies with schedule and user targets, bound to services of the same export; people matched by e-mail to members, nobody invited | `pagerduty.ts`, `oncall.ts` |
| Names that exist: a schedule or escalation policy whose name the company has (case-insensitive) is skipped, never duplicated or merged | `oncall.ts` |
| Bindings: a policy is bound only to services this import created; a binding to a service that existed before (or was skipped) is listed as a `binding` skip and made by hand, so an import never changes the routing of an existing service | `oncall.ts` |
| Limits: 500 objects read; at most 100 objects and 300 checks (counting the automatic SSL check of an https host) created per import (one request transaction, ended by the database after 30 s); 500 people per PagerDuty export; 1 000 000 characters of PromQL per import; 1 MiB file (foundation), 4 MiB per fetched answer, 10 s per request, 25 s per fetch, PagerDuty 5 pages per list and 50 schedules; fetch slots 1 per caller and company, 4 per process; import slots the same | `limits.ts`, `pagerduty.ts` |
| Fetch over https only | `fetch.ts FETCH_SCHEMES` |
| A slow source (answered, then timed out) is `unavailable` with a hint to the export file (T-319) | `imports.controller.ts SLOW_SOURCE` |
| A repeated `Idempotency-Key` with another token replays the stored answer (the token is not part of the request) | `app/idempotency.ts UNHASHED_BODY_FIELDS` |

## Gaps

- YAML is not read (no YAML parser is a dependency of the API): Prometheus rules must be sent as JSON (`unsupported` otherwise).
- Uptime Kuma has no URL import (no HTTP API for monitors); Grafana URL import reads alert rules only (no dashboards).
- Reasons of skips are English texts of the server, not i18n keys.
- An imported schedule sends no realtime `schedule.changed` event (the on-call handlers are built without the publisher): an open
  schedules screen shows it only after a reload.
- The create logic of checks is reached through `ChecksController.create` (and the other controllers); an exported create function
  in each owning module would be a cleaner seam (not done in T-319: it changes four modules outside imports).
- The import slot is per process. With several API replicas two imports of one company can run at once, one in each process; their
  transactions lock the same rows in different orders (the unique index of service names while services are created, then the
  company row of the on-call names) and may deadlock, and then the database rolls one of them back WHOLE (the caller gets the error
  and nothing of that import is kept; retrying is safe, a re-apply skips what exists). Even in one process the slot is released when
  the work ends, before the COMMIT, so a next import can start while the previous transaction commits; it waits on the same locks and
  sees the committed names. Considered, not done (T-319 records it): release the slot after the COMMIT (`afterCommit` runs after a
  COMMIT only, so a rollback would also need a hook or the slot leaks), or a database-level guard per company: the `NO KEY UPDATE`
  of the company row (`lockCompany`) taken FIRST in every import, which serialises imports of one company across replicas and
  removes that lock-order deadlock, at the price of holding the company row for up to 30 s.
- `tls.test-support.ts` is a copy of the test TLS material of `packages/mailer` (not exported); it moves to a shared test-support
  place of the API when one exists.
- `wrapCreators` of `module.ts` is a test-only seam (marked `@internal`): `createApi` builds the application without a Nest testing
  module, so the tests cannot override the `IMPORT_CREATORS` provider.
