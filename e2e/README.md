# e2e (T-120)

Playwright scenarios of the two clickable prototypes of the handoff, on a LOCAL stand only:

| Spec | What |
|---|---|
| `prototype1.spec.ts` | outage path (screens 19-23): a heartbeat check fails -> incident -> overview -> alert mail -> «Беру» -> «Решено» |
| `prototype2.spec.ts` | sign-up and setup (screens 24-31): sign-up, email code, onboarding, environment, on-call, escalation policy, SLO, alert rules |
| `contract.spec.ts` | the panel exactly as it ships against the real API (no shim): reproductions of D1 and D2 (T-374), marked `test.fail` |

Projects: `desktop` 1440x900, `tablet` 768x1024 (touch), `mobile` 390x844 (iPhone 13 profile, chromium), each `-dark` and `-light`
(viewport emulation in Chromium, not an OS simulator or a device), plus `contract`. Every screen visited gets a full-page screenshot and
an axe scan (WCAG 2.1 A/AA; serious and critical violations fail the test); console errors, page errors, failed requests and answers
>= 400 fail the test too (soft assertions: the journey still runs to its end). The anonymous `GET /api/v1/me` 401 before sign-in is the
only expected noise. Moderate and minor axe findings are attached to each test (`axe-moderate-minor.json`), for information.

## Known defects

Defects already in the tracker are listed in `KNOWN` of `support/fixtures.ts` with their task: T-374 (D1-D3, the contract between
panel and API, owner question Q-46), T-375 (D4, D5, D7, D8, D11; D10 is covered by the email channel the outage test sets up),
T-376 (D9, light-theme contrast, Q-45).

- A console, network or axe problem that matches a known defect **on the screens and elements where it was found** (selectors and
  screen names in `support/fixtures.ts`; D2 only without the bridge) becomes a `known-defect` annotation and does not fail the test.
  The same kind of problem anywhere else fails it.
- A step blocked by a known defect (D1, D2, D5, D7) asserts the defect's **symptom** (no request sent, `/me/orgs` 404, the 404 page
  after "Создать расписание", no check offered in the SLO dialog), records it and stops there; everything before it is a hard
  assertion. When the defect is fixed the symptom is gone and the test turns red: that is the signal to assert the working flow.
  The flows behind D5 and D7 are covered meanwhile by tests that create the schedule and the SLO through the API.
- **Kept red on purpose** (in the tracker, not annotated, so the run shows them until they are fixed): D12 (T-376, dark theme: the
  submit button of the "Новое окружение" dialog, `button[form="env-name-form"]`, fails colour contrast) and D13 (T-375: the
  overview banner links to `/incidents/INC-n`, which answers "Такого инцидента нет или у вас нет доступа"; the outage test then
  opens the incident by its id and goes on).
- **New, not in the tracker yet** (red until a task exists and decides): D14, axe `label-content-name-mismatch` on the current
  shift block of the on-call grid (`.oncall-cell > .oncall-block.is-now`), found by the schedule test.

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
| `DOZOR_E2E_API_PORT`, `DOZOR_E2E_WEB_PORT` | from the slot: 3100 + n and 5200 + n (clear of 5173), n = first 16 bits of sha1(slot) mod 800 (`t120a`: 3894, 5994) |
| `DOZOR_E2E_WORKERS` | `6` |
| `DOZOR_E2E_ARTIFACTS` | `<os temp>/dozor-e2e-artifacts` (screens per project, test results, traces, html report) |

Long-running stand for repeated runs: `node e2e/stand.mjs run` in one terminal (Ctrl+C stops the three processes); the config reuses it
only when the state file of the same slot names the same web address and its processes are alive. Every process of the stand
carries `--title=dozor-e2e-<slot>-<name>` in its command line; `stop` kills a recorded PID only when that marker is still there (a
reused PID is left alone), and `status` removes a state file whose processes are gone.
Logs and the generated slot keyring are in `<os temp>/dozor-e2e-<slot>/`. Every test signs up its own person and company, so the suite
reruns on the same slot or on a fresh one.

## Contract bridge (test shim)

The panel and the API disagree on three points (open question Q-46, task T-167), so nothing past the sign-up form works in the
panel on the real stack:

- **D1** the web client sends no unsafe request without a `dozor_csrf` cookie (`app/assumptions.ts`, double-submit), and the API never
  sets one (it checks `Origin` / `Sec-Fetch-Site` instead);
- **D2** the panel loads the companies from `GET /api/v1/me/orgs`, which the API does not have (404: "Не удалось загрузить данные аккаунта");
- **D3** paths without `{org}` need the `X-Dozor-Org` header, which the panel never sends.

The bridge is off by default; the projects of the matrix turn it on (`bridge: true`, `support/fixtures.ts`). It sets the cookie, lets
every request go on in the browser's own network stack (`route.continue`), adding `X-Dozor-Org` only where the request has none, learns
the company from the answer of the panel's own `POST /orgs`, and fulfils only `GET /me/orgs`, from `GET /orgs/{id}` and
`GET /environments`; an upstream answer that is not 2xx is passed through with its status and fails the test. The `contract` project
runs without it (and asserts that). Remove the bridge with T-374.

## Limits

- No public network: the onboarding probe of a service URL cannot answer, so the services step is covered up to the https rule and
  «Пропустить»; cloud checks reach public addresses only, so the outage uses a heartbeat check (`/fail` pings).
- Phone screens 21 and 23 (iOS) are not covered; their web equivalents are the alert mail and the web incident page.
- Not covered: «Обновить статус-страницу» of the incident (needs a status page), «эскалация отменена» as a separate check of the
  escalation panel and the automatic escalation to the second level after 5 minutes, the on-call swap and override of screen 28
  (blocked by D5, and it needs a second member), the agent connecting (needs an agent process).
