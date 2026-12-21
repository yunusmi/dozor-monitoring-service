# Checks module (T-166)

Checks of services: CRUD, a test run without saving (SSRF-safe), SSL checks per https host, secret references, and the checks that
run nowhere (Q-62). The web wiring is T-167.

## API (API.md style)

```
GET    /services/{id}/checks?env=            → (Check + {stats{p95_ms, recent[]}})[]   checks.view (objects)
POST   /services/{id}/checks {kind, config, ...} → 201 Check           checks.manage (engineer, or token checks:write)
GET    /checks/{id}                          → Check                   checks.view (objects)
PATCH  /checks/{id} {kind, ...}              → Check                   checks.manage
DELETE /checks/{id}                          → 204                     checks.manage
POST   /checks/test {kind, config, env_id, run_from, service_id?, timeout_ms?} → 200 TestCheckResponse
                                                                       checks.test (engineer, people only)
GET    /checks/not-running                   → {items[{id, kind, name, service_id, service_name, reason}], truncated}
                                                                       checks.view (objects)
POST   /checks/{id}/run                      → 202 {runs[{agent_id, outcome}]}   checks.manage on the stored check (people only)
GET    /checks/{id}/heartbeat-url            → {token, path}           checks.manage on the stored check (people only), audited
```

`GET /checks/{id}/results` (T-201): the environments in view of the check (objectView: the environments of the check and of its service,
the scope of the caller, live ones only, so an archived environment grants nothing); `env` narrows further, one that is not in view gives an
empty page. Without `step` raw points (check_results_of_org), newest first, with `outcome` (`ok`|`fail`|`no_data`); with `step` one
point per bucket over the environments in view (1m: check_results_1m, no p95; 1h and 1d: histograms added up). Windows: raw and 1m up
to 30 days (default 1 day), 1h up to 400 days (default 7), 1d up to 400 (default 30). Every endpoint of this module is in `@dozor/contracts/checks`.

`stats` of the list (S3/G1, T-413, `stats.ts`): over the environments the row is shown in (`env`, else every one the caller sees the
check in), from `check_results_1h_of_org` of the last 24 hours (`RECENT_WINDOW_MS` of services/overview.ts, the window of the overview).
`p95_ms` adds the hours up as the overview does (`addHour`, `p95Of`: answers with a latency only, T-323). `recent`: one bar per
hourly bucket (`RECENT_BUCKET_MS`), oldest first, at most `RECENT_BARS` (24): `down` with a failure, `up` with results with data and
none failed, no bar for an hour of only no_data or without results. A check without any hour gets `{p95_ms: null, recent: []}`. One
statement for the whole list, the (check, environment) pairs kept in SQL. Members only: an API token gets no `stats` (Q-58). The "degraded" bar of the mockup is not served (open).

## Rules

- **Seeing (Q-51).** The service goes through objectView of services (404 when not visible), each check through objectView of core
  (`kind: 'check'`, its own list or null, the stored environments of its service). A limited caller sees only the environments in
  view of an own list; the list, `env` filter and not-running list go by what the caller sees. A `checks:write` token sees what a
  viewer with its environments sees (the interim of DECISIONS 2026-12-04 for services, until T-178).
- **Changing.** canChange / tokenCanChange with `before` the stored check read and locked in the same transaction and the stored
  environments of its service; archived and deleted environments are left out of both lists (they grant nothing). Creation is
  `before: 'new'`, deletion `after: 'deleted'`. The test is create-shaped: `{before: 'new', after: {envIds: [env_id], serviceEnvIds}}`.
- **Locks.** Insert: KEY SHARE on the company and its environments, NO KEY UPDATE on the service (as the triggers of `checks`).
  Change: the service first (NO KEY UPDATE), then the check (NO KEY UPDATE; FOR UPDATE for a deletion). Referenced secrets FOR SHARE
  in name order: a secret PATCH (NO KEY UPDATE) waits, so a rename, retype or rotation and a new reference cannot both pass
  (`checks.integration.ts`).
- **Saving.** Beyond the contract: environments of the service, agents of the company, timeout at most the interval (Q-36
  provisional), `min_locations` at most the locations, a heartbeat schedule that can fire (Q-35 provisional DST policy), addresses
  as the run reads them: `host[:port]` through parseHost of the checkers (numeric, octal, hex IPv4 spellings become the address)
  then core (an IP only through an agent, Q-39; `_` only through an agent, Q-51), URLs through parseBaseUrl, HTTP endpoints through
  validateHttpUrl (base_url + path of every environment it runs in). Hosts are stored normalised.
- **Secrets.** `{secret: name}` at the top of a config or in an HTTP header. The name must be a secret of the company; its type must
  fit the field (`auth` of rabbitmq/kafka: login, `token` of k8s: token, `ca`: ca_cert, a password or header: password/token/login).
  Header values must be usable as header values in every environment the check runs in. Q-58 (open): `LIMITED_SECRET_RULE =
  'env_values_only'`: a limited caller references a secret only when it has its own value for every environment of the run.
- **SSL per https host** (`ssl.ts`): creating an HTTP check, or changing its reach (address, interval, locations, environments),
  creates one SSL check per https host:port of the base URLs of its environments that the service does not have yet, in those
  environments, with the locations and timing of the HTTP check. A change of the severity or other fields alone adds none: an SSL
  check that was deleted comes back on a change of reach, not on a change of the severity (the limits of unconfirmed domains judge them).
- **Heartbeat token.** Issued at creation, stored hashed and encrypted (Q-42), never in `config`. No answer of a check carries it
  (create, list, get, change; T-209): only `GET /checks/{id}/heartbeat-url` shows it, see below.
- **Test (`probe.ts`).** From the cloud only, every kind the worker runs from the cloud: http, ssl, dns, tcp, postgres, redis,
  rabbitmq, kafka, k8s, node (T-384); a heartbeat only says whether its schedule can fire. An agent location is 409 `invalid_state`
  until T-410: the agent protocol cannot carry a draft (`check.run_now` names a check of the agent's config.sync, and its `result`
  answers no request). Public addresses only; names resolved once and every answer checked; redirects re-checked by the checker;
  data checkers connect to the address `guardedDial` approved, kafka, k8s and node to the address `guardedApprove` approved (also
  every broker a Kafka cluster advertises). A refused internal address and a name that does not exist give the same answer
  (`ENOTFOUND`). kafka, k8s and node answer with the codes of their checkers and their conditions as assertions (fixed names, at most
  50; never error params or the payload) under `CLOUD_INFRA_RULES`, the worker's provisional sets (Q-59, pinned by `checks.test.ts`).
  Kafka brokers are normalised and audited as the run reads them; an IP address is 400 on its field, as when a check is saved.
- **Cleartext credentials (Q-86, interim: refuse, as the worker).** A postgres password without `ssl: true`, a redis password
  without `tls: true`, a rabbitmq login over a management URL that is not `https://`, Kafka SASL without TLS and a secret header
  over an address that is not `https://` are refused with 200 `{ok: false, error: "cleartext_credentials (field=password|auth|headers)"}`
  (the code and text of the worker's result). The controller refuses after the names, types and scope of the secrets are checked and
  before any value is decrypted or anything resolved; nothing is audited (nothing is sent). `cleartextCredentials` mirrors
  `apps/worker/src/checks/cleartext.ts` (apps do not import each other); `checks.test.ts` pins both to the same answers and rule.
  Since T-202 the run is in the steps of `app/probe-steps.ts`: the handler (step 1: rights, secrets read, audit entry) answers
  `testProbe(...)`; the pipeline commits, runs the probe with no transaction or connection held under `TEST_PROBE_CAPS` (one per
  caller, two per process, one per company: INTERIM, Q-87; the run's time-out plus 2 s), then reads the rights of the caller again
  in a short transaction (a member removed meanwhile gets 404, one demoted below engineer 403; nothing is written either way) and
  answers. A run the caps would refuse is refused (429) at the top of the handler, before any secret is decrypted. `gate.ts` (`TestRuns`) now bounds only
  step 1 (one per caller, two per process). A refusal is 429 `rate_limited` with Retry-After at once, never queued; `timeout_ms`
  at most 10 s (Q-87, interim). A run that uses secrets is audited (`checks.test`: kind, normalised target, environment,
  `references` = secret names; never values), and that entry is committed before the probe sends anything.
  Accepted limitation (T-202 review): step 3 re-checks the membership and role of the caller, not the object-level rights of step 1
  (`assertMayChangeCheck`, `assertLimitedMayUse` of the secrets): a member whose environments were narrowed while the probe ran still
  gets its answer. The window is at most the run's time-out plus the grace of the caps (12 s), and nothing is written.
- **Order of a change.** canChange first (and the own environment list), then everything that reads the secrets it names: a caller
  who may not save the check learns nothing of their names or types.
- **Not running (Q-62).** `no_environments` (no enabled, live environment of its service in its list), `agent_removed`,
  `agent_offline` (agent locations only, none usable). `domain_revoked` (T-353): the cloud runs are paused after a revoke of a domain
  (`cloud_paused_reason`, `pause.ts`); a save whose new reach the limits allow resumes them (audit `checks.cloud_resumed`, cause
  `check_saved`). Paused checks are not counted against the limits.

## Run now (T-253, `run-now.ts`)

POST /checks/{id}/run, the "Проверить сейчас" button. The spec has the button and the agent message `check.run_now`, nothing more;
decided here (owner to confirm):

- **Agent locations only.** Every `agent:<id>` location of the check that is an agent of this company is asked through
  `AGENT_COMMANDS` (agents module: this process, else the process holding the connection through RabbitMQ). Cloud locations are not
  run on demand (the cloud runs on the worker's grid); a check without an agent location (cloud only, heartbeat) is 409
  `invalid_state` and nothing is sent or audited; one whose agents were all removed too.
- **Rights.** Whoever may change the check (`checks.manage`, canChange with the stored check on both sides, so a limited member must
  cover all its environments); a check the caller does not see is 404. People only, no API token.
- **Steps** (app/probe-steps.ts): step 1 in the transaction (the check, the rights, the agents, the limits, the audit entry
  `checks.runNow` with `agent_ids`, committed before anything is sent); step 2 asks every agent at once with no transaction held
  (at most `RUN_NOW_STEP_MS` 8 s; the relay waits 5 s for the holder); step 3 answers. Idempotency-Key accepted, the answer stored.
- **Answer.** 202 `{runs[{agent_id, outcome}]}` when at least one agent got it. None did: `unreachable` (the holder could not be
  asked or failed) 503; `busy` or `rate_limited` 429 with Retry-After 10; else 409 `invalid_state` naming why the first agent did
  not (not connected, does not run the check, config too large). A step 2 past its time is 503.
- **Limits (INTERIM, in the memory of one process like the other API limits, Q-72):** `RUN_NOW_LIMITS` 10 per person and 60 per
  company per minute (counted after the rights check, so a refused caller does not use the company's window); `RUN_NOW_CAPS` one per
  person, four per company, twenty per process at once; and the holder's cooldown of 10 s per agent and check (agents/commands.ts),
  which holds across processes.
- An application without the agents module answers 503. Tests: `run-now.test.ts`, `run-now.integration.ts` (two API processes).

## The ping URL of a heartbeat (T-209, X5, Q-42)

`GET /checks/{id}/heartbeat-url` decrypts the stored copy of the token and answers `{token, path}`; `path` is the ping path of
`heartbeat.ping` (`/api/v1/heartbeat/<token>`, Q-05 open) relative to the API origin, `/start`, `/finish`, `/fail` are appended to it.

- **Rights.** People only (the descriptor takes no API token). Whoever may change the check: canChange of `checks.manage` with the
  stored check on both sides (the run-now rule), so a member limited to some environments gets the URL only when it covers every
  environment of the check (a ping marks the job alive in all of them); one that sees the check without covering it gets
  `env_scope_denied`. A check the caller does not see, or one that is not a heartbeat, is 404. INTERIM, owner question.
- **Audit.** Every reveal writes `checks.heartbeatUrl` (`{kind, service_id}`, never the token) in the transaction of the answer: a
  reveal that is not recorded is not sent. The answer is `Cache-Control: no-store` (the pipeline, every signed-in answer), takes no
  Idempotency-Key and is never stored.
- A creation no longer returns the token (INTERIM, owner question): the client asks this route after creating a heartbeat.

## Deploy: resolvers and Dozor's own addresses (T-203, T-355)

Every name a customer gives is resolved through `CLOUD_PROBE_RESOLVERS`, and `CLOUD_PROBE_DENY_CIDRS` is refused, everywhere the
cloud reaches it: check test runs (POST /checks/test) and URL imports (`imports/module.ts` `productionFetch`) through `probe.ts`
`cloudProbeTools`, the alerting channel tests (`alerting/channel-test.ts`), the domain verifier (`domains/verifier.ts`
`productionProbeSettings`, also used by status pages), and in the worker its cloud checks, its domain proof probe and its webhook
deliveries (apps/worker/src/checks/README.md). One implementation, `@dozor/checkers/cloud` `public-resolvers.ts`; `probe.ts`
wraps it (`cloudProbeSettings`). Set the same values on the API and on every worker. A malformed value stops the start; the message
names the variable, never the value.

| Variable | Format, limits | Unset |
|---|---|---|
| `CLOUD_PROBE_DENY_CIDRS` | comma separated CIDRs (`203.0.113.0/24, 2001:db8::/32`), at most 256 items, 16 KiB | **production (`NODE_ENV=production`) does not start**; elsewhere empty |
| `CLOUD_PROBE_RESOLVERS` | comma separated `ip`, `ip:port`, `[ipv6]:port` (a bare IPv6 means port 53), at most 4, tried in order | `1.1.1.1`, `1.0.0.1` (port 53) |

- **Production must fill `CLOUD_PROBE_DENY_CIDRS`** with Dozor's own public addresses, its load balancers and the NAT64 prefix of
  its network: public addresses the private-range rules do not cover, which a test run must never reach. The list is also the
  deny list of the alerting channel tests, the domain verifier and everything the worker reaches for a customer.
- **Resolvers.** No user-given name is ever resolved by the resolver of the API or worker machine: it knows
  internal names, answers split horizon and its timing tells which internal names exist. Every name without an explicit server
  (the addresses to dial, also after a redirect, a DNS check resolver given by name) goes to `CLOUD_PROBE_RESOLVERS`. Each must be
  a public address outside the deny list (a resolver of Dozor's own network is refused at start, the default ones too) and
  reachable from the API (test runs, URL imports, the domain verifier, channel tests) and the workers over UDP and TCP 53 (or its
  port): open that egress.
- **Egress to the resolvers must not be redirected.** Outgoing UDP/TCP 53 to the configured resolvers must reach them as
  addressed: a network that transparently redirects DNS traffic to a local resolver brings the host resolver (internal names,
  split horizon) back. Check this on the production network.
- **DNS checks without a resolver always ask `1.1.1.1`** (`CLOUD_RULES.dns`, Q-53), whatever `CLOUD_PROBE_RESOLVERS` says; do
  not deny-list or block it. A DNS check that names a resolver address asks that one (judged by the policy).
- **Failover with a share of the time.** The next resolver is asked only after a failure (SERVFAIL, refusal, timeout), never after
  "no such name". Each attempt gets its share of the time left (the rest divided by the resolvers not yet asked), so a silent first
  resolver leaves time for the next one; a fast failure leaves the rest of its share to the others. With two resolvers the first
  gets half the time: a slow but working first resolver now times out sooner and the second answers.
- **Every c-ares query ends at its time-out** (`nodeDnsTransport`): the first try waits `timeoutMs / 7` (at least 50 ms; three tries
  with c-ares doubling fit into the time) and a hard deadline ends the query with ETIMEOUT. This holds for every user of the
  transport, the agent and DNS checks with an explicit resolver too; before, a silent server could hold a query up to about 2.3
  times its time-out.

## Not done here

- SSL checks when an address is changed in the services module (no HTTP check saved): services/ is not owned by T-166.
- Tests through an agent: T-410.

## Limits of unconfirmed domains (T-199, Q-06)

`unverified.ts`: create, change and the automatic SSL checks call `enforceUnverifiedDomainLimits` (domains/limits.ts) when a cloud
check reaches a host no confirmed domain covers (every host: one per environment for http, the config address for the others; a change
of address, interval, locations or environments is judged again). The other unconfirmed checks of the company are counted in the
transaction under the company row (NO KEY UPDATE, taken before the service). `AGENT_CHECKS_EXEMPT = true` (Q-06, placeholder):
agent-only checks and heartbeats are exempt. Gap: an address change in the services module does not re-judge its checks.

Lock order (T-199 review): the company row is taken BEFORE `canChange` (`assertMayChangeCheck`), not after it. The authorization needs
the service and the stored check, which are read and locked in the transaction (service first); taking the company row after them
would invert the order of backend.md (company, then service) that the services module keeps. So a caller who may not save the check
waits on the company lock before it is refused (it learns nothing from the wait). An update that changes neither the address, the
interval, the locations nor the environments takes no company lock, is not judged, and adds no SSL checks.
