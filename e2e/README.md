# e2e (T-120)

Playwright scenarios of the two clickable prototypes of the handoff, on a LOCAL stand only:

| Spec | What |
|---|---|
| `prototype1.spec.ts` | outage path (screens 19-23): a heartbeat check fails -> incident -> overview -> alert mail -> «Беру» -> «Решено» |
| `prototype2.spec.ts` | sign-up and setup (screens 24-31): sign-up, email code, onboarding, environment, on-call, escalation policy, SLO, alert rules |
| `contract.spec.ts` | the contract between panel and API (T-374): sign-up, code and first company from the panel without a CSRF cookie (D1), the companies from `GET /me/orgs` (D2), `X-Dozor-Org` on every company path without `{org}`, none on account routes (D3), the wizard redirect of an account without a company (T-375) |

The public demo (T-501) has its own offline pass, outside the stand: build it (`pnpm --filter @dozor/web exec vite build --config src/app/build/public-demo.ts`), then `node e2e/demo/menu.mjs [screenshot folder]` opens every menu entry in ru and en and fails on a placeholder, an empty page, a console error or any network request.

Projects: `desktop` 1440x900, `tablet` 768x1024 (touch), `mobile` 390x844 (iPhone 13 profile, chromium), each `-dark` and `-light`
(viewport emulation in Chromium, not an OS simulator or a device), plus `contract`. Every project runs the panel exactly as it ships
against the real API: there is no test shim (the contract bridge of T-120 was removed with T-374). Every screen visited gets a full-page screenshot and
an axe scan (WCAG 2.1 A/AA; serious and critical violations fail the test); console errors, page errors, failed requests and answers
>= 400 fail the test too (soft assertions: the journey still runs to its end). The anonymous `GET /api/v1/me` 401 before sign-in is the
only expected noise. Moderate and minor axe findings are attached to each test (`axe-moderate-minor.json`), for information.

## Known defects

Known defects are listed in `KNOWN` of `support/fixtures.ts` with their task. None is open now: the last ones, D14 (the current
shift block of the on-call grid) and D8 (the archive button of an environment, now "Отправить в архив окружение <name>"), were fixed
by T-377 and are no longer exempt.

- A console, network or axe problem that matches a known defect **on the screens and elements where it was found** (selectors in
  `support/fixtures.ts`) becomes a `known-defect` annotation and does not fail the test. The same kind of problem anywhere else
  fails it.
- Fixed and asserted as working flow: D1-D3 (the contract between panel and API, Q-46, T-374: `contract.spec.ts`), D4 (the
  ForbiddenError before the company exists, T-375 and T-374), D5 (no dead "Создать расписание" link, T-375), D7 (the SLO dialog
  offers the checks and saves, T-375), D8 on the company switcher and D11 (axe, T-375), D8 on the archive button and D14 on the on-call grid (axe, T-377), D9 and D12 (colour contrast of the light and dark themes, T-376),
  D10 (the outage test sets up an email channel), D13 (the overview banner opens the incident, T-375), D15 (axe
  `label-content-name-mismatch` on the profile menu trigger of the tablet and mobile layouts: its initials are drawn by CSS from
  `data-initials`, its name "Профиль: <name>" is unchanged, T-374; found by the schedule test, whose person has a name).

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

## Panel and API (T-374)

The panel follows the API as built (owner answer to Q-46): CSRF is the API's `Sec-Fetch-Site` / `Origin` check of the cookie session
(the browser sets both, the panel sends no token and needs no cookie of its own), the companies come from `GET /api/v1/me/orgs`, and
every call to a company path without `{org}` carries `X-Dozor-Org` with the id of the company of the screen that asks (an account
route such as `/me`, `/me/orgs`, `/auth/*` or `POST /orgs` carries none). The tests' own API calls
(`api()` in `support/fixtures.ts`) send `Origin` and the company of `companyState` the same way.

## Limits

- No public network: the onboarding probe of a service URL cannot answer, so the services step is covered up to the https rule and
  «Пропустить»; cloud checks reach public addresses only, so the outage uses a heartbeat check (`/fail` pings).
- Phone screens 21 and 23 (iOS) are not covered; their web equivalents are the alert mail and the web incident page.
- Not covered: «Обновить статус-страницу» of the incident (needs a status page), «эскалация отменена» as a separate check of the
  escalation panel and the automatic escalation to the second level after 5 minutes, the on-call swap and override of screen 28
  (no schedule-create screen yet, and it needs a second member), the agent connecting (needs an agent process).
