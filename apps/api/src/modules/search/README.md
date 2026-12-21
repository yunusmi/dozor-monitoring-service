# search (API)

GET /search feeds X6: the ⌘K palette and the /search page of the web (T-393). Contract: `@dozor/contracts/search` (`searchGet`,
`SearchQuery`, `SearchResult`).

```
GET /search?q=&env=&limit= → {items[{type, id, title, env_id, env_name, service_id, service_name, number, status}], truncated}   services.view (objects)
```

- **What is matched.** `q` (1..100 characters, not blank, trimmed) as a substring of the name or title, without regard to case
  (`strpos(lower(...))`, so `%`, `_` and `\` are plain characters): service name, incident title, the label of a check (a check has no
  name: `GET /health`, `postgres db:5432/app`, as the lists show it, `checks/view.ts` `checkLabel`), schedule name. An incident is also
  found by its number: `147`, `#147`, `INC-147`, `inc 147` (any age, first in its kind).
- **Who sees what.** The route is `services.view`: a viewer and up; a member limited to some environments passes while one of them
  exists (else `env_scope_denied`). Every kind is asked of core again with its own action (`services.view`, `incidents.view`,
  `checks.view`, `schedules.view`): a kind the role may not see is not searched. A limited member finds a service and a check through
  `objectView` (archived environments grant nothing, `checks/access.ts` `checkView`), an incident by the SQL of GET /incidents
  (environment in scope, its service in that environment), and every schedule (company-wide, reach `shown`, as GET /schedules).
  A member of every environment finds what the lists show them: also a service in no live environment and an incident of an archived
  environment (its `env_name` is null). API tokens are not callers of this route (people only).
- **`env`.** Narrows services, checks and incidents to that environment; schedules are not narrowed. An environment the caller does
  not see (outside the scope, archived, of another company, unknown) gives only schedules, never an error (as GET /services).
- **One hit per environment.** A service or check seen in several environments is one hit per environment (X6: "gateway production",
  "gateway staging"), in the order of the environments of the company; one seen in none is one hit with `env_id` null.
- **Order.** Kinds in the order service, incident, check, schedule. Services, checks, schedules: a name that starts with the text, then
  by name, then id. Incidents: the typed number, then open before resolved, then newest.
- **Bounded.** At most `SEARCH_PER_KIND` (10) hits per kind and `limit` (default 20, at most 50) in all; when the kinds together have
  more, one of each kind in turn, so a short answer keeps every kind (`match.ts` `allocate`). `truncated` says hits were cut, or that a
  long list was not searched whole: incidents by title only among the newest `INCIDENT_SCAN` (5000) of the company, checks among the
  newest `CHECK_SCAN` (5000). Every statement names `org_id` and runs in the transaction of the request (RLS); services and schedules
  read one row more than their kind may show; no statement per object.
- **Indexes.** No index of its own (T-393 brief: none without the owner). Incidents use `incidents_started_idx` (the window) and the
  unique `(org_id, number)`; services and schedules are scanned per company. A trigram index (`pg_trgm`) on names and titles would
  lift the incident window; it is an open point of T-393, not taken.
- **Nothing is written**: no audit entry, no Idempotency-Key.

Tests: `search.test.ts` (route, matching, sharing the answer), `search.integration.ts` (real database: every kind, environments,
limited member, archived environment, other company, number, case, literal text, limits and windows).
