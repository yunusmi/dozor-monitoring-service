# AI summary sweep (T-082)

`summaries.ts`: the summary of open incidents (BUSINESS_LOGIC 11), recomputed when an incident has an event newer than its summary, at most
once a minute per incident. The top of the file has the steps (claim, ask with no transaction held, compare-and-set write), the grants
and what is logged. Providers, prompts and the data of one incident: `@dozor/contracts/incidents/ai`.

## Wiring

- `config.ts` reads the providers (`config.ai`, `aiSettingsFromEnv`; the variables are listed at its top and in the API's
  `modules/ai/README.md`). AI is never required: a variable set wrong is ignored and named once (`ai.settings_ignored`), not a start error.
- `worker.ts` calls `startAiSummaries({ system, app, logger, settings: config.ai })` right after the escalation timer, on the scheduler
  instance (`WORKER_SCHEDULER=on`). No provider in any region: null, nothing runs. Several workers may run it at once.
- It is stopped with the other producers in `close()` (`worker.ai_summaries_stop_failed` on a failure) and in the failed-start path.
  `worker.started` says `aiSummaries: true|false`.
- Tests: `wiring.test.ts` covers the start, the switch and every stop path; `summaries.test.ts` covers `loadConfig`.

## Limits and interim values

- `INTERIM_AI_PARAMS`: language `ru`, one attempt per minute per incident. `LIMITS`: 24 000 characters of data per prompt (oldest events
  dropped first), 150 events, 20 alerts, 5 failures, 5 deploys; answers cut per field.
- Only open incidents are summarised: dozor_system may read only `org_id, id, status` of incidents, so a resolved incident keeps the last
  summary it had. The company list is `SELECT DISTINCT org_id ... WHERE status <> 'resolved'` (no index covers it without `kind`).
- Fair between companies: at most 10 asks a pass and 3 a company (`asksPerCompany`); the next pass goes on after the last company
  served, the end of the list starts over.
- The claim blocks on a stamp within one minute around the database clock, a little in the future included (`now()` is the start of
  a transaction, so a concurrent claim may carry a later stamp); a stamp further in the future or of a wrong type does not block.
- A failure is stored as `summary_error` (the previous summary stays) and tried again after the minute, when a new event came.
- Not audited: derived data of the worker, like a notification.
