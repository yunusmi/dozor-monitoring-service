# e2e (T-120)

Playwright scenarios of the two clickable prototypes of the handoff, on a LOCAL stand only:

| Spec | What |
|---|---|
| `prototype1.spec.ts` | outage path (screens 19-23): a heartbeat check fails -> incident -> overview -> alert mail -> «Беру» -> «Решено» |
| `prototype2.spec.ts` | sign-up and setup (screens 24-31): sign-up, email code, onboarding, environment, on-call, escalation policy, SLO, alert rules |
| `contract.spec.ts` | the panel exactly as it ships against the real API (no shim): reproductions of D1 and D2 below |

Projects: `desktop` 1440x900, `tablet` 768x1024 (touch), `mobile` 390x844 (iPhone 13 profile, chromium), each `-dark` and `-light`
(viewport emulation in Chromium, not an OS simulator or a device), plus `contract`. Every screen visited gets a full-page screenshot and
an axe scan (WCAG 2.1 A/AA; serious and critical violations fail the test); console errors, page errors, failed requests and answers
>= 400 fail the test too (soft assertions: the journey still runs to its end). The anonymous `GET /api/v1/me` 401 before sign-in is the
only expected noise.

## Run

```sh
pnpm install --frozen-lockfile
node e2e/run.mjs                              # all projects; starts the stand itself (e2e/stand.mjs run) and stops it afterwards
node e2e/run.mjs --project=desktop-dark       # one project
node e2e/run.mjs prototype1 --project=mobile-light
```

`run.mjs` uses the Playwright and `@axe-core/playwright` of `apps/web` (NODE_PATH); no package is added. The Chromium of Playwright
1.65 must be installed already (`ms-playwright/chromium-1255`).

The stand (`e2e/stand.mjs`): migrates the slot database, then runs the API (`:3120`), the worker (scheduler, heartbeat sweep, incident
engine, notifier with email to Mailpit; no cloud locations) and the web dev server (`:5120`, proxy to the API) of this checkout. It uses
the shared dev stand (`dev.compose.yml`, project `dozor-dev`) and never starts, stops or changes its containers.

| Variable | Default |
|---|---|
| `DOZOR_E2E_SLOT` | `t120a` (database `dozor_t120a`, vhost `slot_t120a`); create a slot with `sh infra/dev/db.sh create <slot>` |
| `DOZOR_E2E_API_PORT`, `DOZOR_E2E_WEB_PORT` | `3120`, `5120` |
| `DOZOR_E2E_WORKERS` | `6` |
| `DOZOR_E2E_ARTIFACTS` | `<os temp>/dozor-e2e-artifacts` (screens per project, test results, traces, html report) |

Long-running stand for repeated runs: `node e2e/stand.mjs run` in one terminal (Ctrl+C stops the three processes); the config reuses it.
Logs and the generated slot keyring are in `<os temp>/dozor-e2e-<slot>/`. Every test signs up its own person and company, so the suite
reruns on the same slot or on a fresh one.

## Contract bridge (test shim)

The panel and the API disagree on three points (open question Q-46, task T-167), so nothing past the sign-up form works in the
panel on the real stack:

- **D1** the web client sends no unsafe request without a `dozor_csrf` cookie (`app/assumptions.ts`, double-submit), and the API never
  sets one (it checks `Origin` / `Sec-Fetch-Site` instead);
- **D2** the panel loads the companies from `GET /api/v1/me/orgs`, which the API does not have (404: "Не удалось загрузить данные аккаунта");
- **D3** paths without `{org}` need the `X-Dozor-Org` header, which the panel never sends.

The projects of the matrix run with `bridge: true` (`support/fixtures.ts`): the test sets the cookie, answers `/me/orgs` from
`GET /orgs/{id}` and `GET /environments` of the company the person created, and adds the header. Everything else goes to the API
unchanged. The `contract` project runs without it and stays red until D1 and D2 are fixed. Remove the bridge when T-167 lands.

## Limits

- No public network: the onboarding probe of a service URL cannot answer, so the services step is covered up to the https rule and
  «Пропустить»; cloud checks reach public addresses only, so the outage uses a heartbeat check (`/fail` pings).
- Phone screens 21 and 23 (iOS) are not covered; their web equivalents are the alert mail and the web incident page.
