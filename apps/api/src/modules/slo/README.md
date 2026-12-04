# SLO module (T-149, T-153)

`GET/POST /api/v1/slos`, `PATCH /api/v1/slos/{id}`, `GET /api/v1/slos/{id}/budget`, `GET /api/v1/slos/{id}/series` (contracts:
`@dozor/contracts/slo`). The analytics module (`../analytics`) is described at the end.

## Access

- Seeing (list, budget, series): `slo.view`. A member limited to some environments sees every SLO (Q-51); the budget they get counts only the
  results of the environments `objectView` of core gives them for each check.
- Creating and changing: `slo.manage`, company-wide, so never for a member limited to some environments.
- API tokens cannot read `/slos`, on purpose: the descriptors accept a session or a bearer token of a person only (`USER`), so a token
  gets 401 (deny by default). A reading scope for SLOs would be a change of the contract and of `TOKEN_SCOPES` in core/config.
- Every create and change writes `audit_log` (before and after for a change).

## Numbers

Every budget and burn-rate number is made by `@dozor/core/slo` from counts (`budget.ts`); `store.ts` only reads the counts.

- Window: the last `window_days`, ending at the last whole minute, starting at the first whole hour inside it (at most one hour shorter).
  Whole hours come from the hourly aggregate (kept 400 days), the hour in progress from the minute aggregate (availability) or the raw
  results (latency). Burn rates: the minute aggregate (availability) or the raw results (latency) of the last 1 h and 6 h.
- Availability: ok of ok + fail; `no_data` results are no event.
- Latency: results with a latency below `threshold_ms` of those with a latency. For whole hours the hourly histogram is used (buckets of
  100 ms from 0 to 10 s). It is exact for a threshold on the 100 ms grid up to 10 000 ms; otherwise the bucket with the threshold inside
  counts as slow. **Threshold cap (T-153): the contract refuses a threshold above 10 000 ms** (`MAX_LATENCY_THRESHOLD_MS`). This is the
  simpler correct option: raw results are kept 30 days only, so a fallback to them could not count a window of up to 400 days. A stored
  SLO with a larger threshold (made before T-153) still reads in the list, and its budget and series answer 409 `invalid_state` (never
  a wrong number) until the threshold is lowered.
- `observed_min` (budget) and `observed_ms` (series): observed time at HOUR precision everywhere (T-153 review): a whole hour with an
  event of the SLI (availability: an ok or failed result; latency: a measured latency) of any check of the SLO counts 60 minutes, the
  hour in progress with an event counts its elapsed minutes; a daily bucket sums its observed hours. So the observed time does not
  depend on the interval of a check (one result every 5 minutes observes the hour as fully as one every second), and the budget reads
  only the hourly rows of the whole hours plus the minute rows of the hour in progress.
- No event in the window: 200 with `status: no_data`, `used_min` and `left_pct` null (core: no data, never a full budget). A burn
  window without events has a null `burn_rate`, never 0.
- Series: buckets [now - window_days, now) without holes, hourly for a window up to 7 days, by UTC day for longer ones, then the hour in
  progress; the part before the first whole hour has no observed time (the budget does not count it either). `down_ms` of a bucket is
  its observed time times the failed share of its events (`downOf`, the one estimate of this module). The web judges a list row on
  the same observed time: `used_min` and `left_pct` of `/budget` are core `errorBudget` with spent = failed share of the events times
  `observed_min` (T-185), and the web uses `left_pct` directly. List and detail agree approximately (equal when the events are even over
  the observed hours; the detail sums per bucket).
  Burn windows 1 h, 6 h (budget) and 3 d (series): minute aggregate (availability) or raw results (latency).

## Analytics (`../analytics`)

- `GET /api/v1/analytics?period=Nd` and `GET /api/v1/analytics/records?from&to` (at most 800 days), action `analytics.view` (viewer,
  reach `shown`, T-153): a member or token limited to some environments gets in while one of them exists, and the handler filters every
  incident and alert by the environments of `viewScope` / `tokenViewScope` (counts, noisy checks, MTTA and names included).
- `oncall_load` and `pages` are null: they are about who was paged, and no paging record exists yet (incident events `notified` carry
  no person; the notifier is a later task). `acks_by_user` gives who acknowledged what. Fill both once the notifier records pages.
- `previous_available` of the records is false when `from` is more than 400 days back (Q-62).

## Tests

- `pnpm --filter @dozor/api exec vitest run src/modules/slo src/modules/analytics`: unit and HTTP tests (in-memory stores).
- `DOZOR_IT_DATABASES=<two slots> pnpm --filter @dozor/api exec vitest run --config test/vitest.integration.config.ts`: the shared
  integration run; `slo.integration.ts` covers both modules on the migrations of T-023 (slos, results and aggregates, incidents).
