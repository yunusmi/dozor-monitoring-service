# AI summary sweep (T-082)

`summaries.ts`: the summary of open incidents (BUSINESS_LOGIC 11), recomputed when an incident has an event newer than its summary, at most
once a minute per incident. The top of the file has the steps (claim, ask with no transaction held, compare-and-set write), the grants
and what is logged. Providers, prompts and the data of one incident: `@dozor/contracts/incidents/ai`.

## Wiring (not in this directory's owns)

`startAiSummaries({ system, app, logger, env })` starts the sweep when at least one region has a provider and returns it (else null, nothing
runs). In `apps/worker/src/worker.ts`, next to the escalation timer (several workers may run it at once):

```ts
import { startAiSummaries, type AiSummaries } from './ai/summaries.ts';
// let ... = null; with the other sweeps
let aiSummaries: AiSummaries | null = null;
// after escalation.start():
aiSummaries = startAiSummaries({ system: system(), app: app(), logger, env: process.env });
// in every stop path, with the other sweeps:
await aiSummaries?.stop().catch(() => undefined);
```

## Limits and interim values

- `INTERIM_AI_PARAMS`: language `ru`, one attempt per minute per incident. `LIMITS`: 24 000 characters of data per prompt (oldest events
  dropped first), 150 events, 20 alerts, 5 failures, 5 deploys; answers cut per field.
- Only open incidents are summarised: dozor_system may read only `org_id, id, status` of incidents, so a resolved incident keeps the last
  summary it had. The company list is `SELECT DISTINCT org_id ... WHERE status <> 'resolved'` (no index covers it without `kind`).
- A failure is stored as `summary_error` (the previous summary stays) and tried again after the minute, when a new event came.
- Not audited: derived data of the worker, like a notification.
