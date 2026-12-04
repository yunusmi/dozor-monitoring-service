# SLO module (T-149)

`GET/POST /api/v1/slos`, `PATCH /api/v1/slos/{id}`, `GET /api/v1/slos/{id}/budget` (contracts: `@dozor/contracts/slo`).

## Access

- Seeing (list, budget): `slo.view`. A member limited to some environments sees every SLO (Q-51); the budget they get counts only the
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
  counts as slow. **Above 10 000 ms every latency of 10 s or more counts as slow, even below the threshold**, so the budget of such an
  SLO is too pessimistic for its whole hours. A cap of `threshold_ms` in the contract or a fallback to the raw results is T-153.
- No event in the window: 409 `invalid_state` (core: no data, never a full budget; the contract has no such answer). A burn window
  without events answers 0.

## Tests

- `pnpm --filter @dozor/api exec vitest run src/modules/slo src/modules/analytics`: unit and HTTP tests (in-memory stores).
- `DOZOR_IT_DATABASES=<two slots> pnpm --filter @dozor/api exec vitest run --config test/vitest.integration.config.ts`: the shared
  integration run; `slo.integration.ts` covers both modules on the migrations of T-023 (slos, results and aggregates, incidents).
