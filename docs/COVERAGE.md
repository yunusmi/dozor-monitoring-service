# Handoff coverage map

**2026-12-09.** This file compares the design handoff (`design_handoffs/design_handoff_dozor`) with the code on `main`. Six read-only Opus
audits produced it: API, business logic, data model, core web screens, settings/onboarding/platform screens, and mobile. The
orchestrator verified the key claims (marked [v]).

Statuses:
- **done**: implemented against the real API and tested.
- **partial**: what is missing is listed next to it.
- **missing**: not built.
- **Q-NN**: waits for the owner's answer.

Work on unmerged branches is named as T-NNN (branch).

## What is done
- **Data model:** every table of DATA_MODEL exists, with company RLS and a model. All 11 check kinds have a config schema and a checker.
- **API.md:**
  - auth, 2FA, sessions, devices, pairing code;
  - companies, members, invites, tokens, audit, export;
  - environments with copy and dry run;
  - services, addresses, dependencies, graph;
  - checks with test and results;
  - secrets, agents, heartbeat;
  - incidents list, get, ack, escalate, notes, resolve, manual create, postmortem;
  - maintenance;
  - schedules, timeline, overrides, swaps;
  - escalation policies with simulation;
  - alert rules, channels, routes, templates, personal rules, digest settings;
  - SLO with budget;
  - deploys, status pages, imports, the public status API;
  - the WebSocket gateway;
  - the agent protocol core;
  - the one-time push ack token and the Telegram buttons.
- **Business logic:**
  - passwords, email code, slug, region, role matrix, env scope, invites, TOTP, backup codes, lockout, audit;
  - environment copy and auto SSL;
  - dependency cycles refused;
  - check intervals, jitter, regions, HTTP all-conditions, thresholds, heartbeat;
  - agent offline gives an incident and no_data;
  - flapping, quorum, grouping under the root cause, one open incident per check, maintenance suppress;
  - cooldowns, recovery only when closed;
  - escalation timers, repeat, atomic ack;
  - close by the database, MTTA/MTTR;
  - schedules with layers, overrides, restrictions, vacations, swap;
  - outbox with backoff, 5 attempts, 60-min expiry;
  - Telegram, iOS and Android push payloads;
  - SLO budget, secrets, deploy link;
  - unverified-domain limits, abuse flags, rate limits.
- **Web:** every feature talks to the real API; fakes run only in demo mode.
  - Done: theme, i18n ru/en, adaptive layouts W1-W4, O1-O3, T1-T3, A1-A6, X1-X3, X5, X6, S2, S5, S6, K3, K5, I1, I2, R2, N1, N5, G2, Q3.
  - Also done: the public status page C1 (apps/status) and the landing page L1 (apps/site).
- **Mobile (never compiled):**
  - On both platforms: shell, incidents, services, swap, sign-in to dozor.dev, offline action queue, widgets.
  - iOS also has: the critical alert screen, its own server address, the test alert, tablet, watch, push registration, ACK/ESCALATE/SNOOZE.

## Gaps by area

### Incidents and engine
| Gap | Status |
|---|---|
| The engine ignores the company's saved alert rules (thresholds, flapping, cooldowns, lifecycle per environment) and uses fixed interim values [v] | missing (questions Q-16, Q-27, Q-29, Q-31, Q-41 are in the engine params) |
| Snooze: `POST /incidents/{id}/snooze`; the iOS SNOOZE button has no server route | missing (contract only) |
| Status-page update from an incident, `POST /incidents/{id}/status-page` | missing (contract only, T-268) |
| Automatic status-page update on a critical incident, from a template | missing |
| Orphaned incidents closed after 7 days | T-058 (branch, in review) |
| Live updates: the worker publishes nothing to WebSocket (incident opened or escalated by the engine, check.result, service.state); the web client is wired [v] | missing |
| Analytics on-call load (who was paged) | partial, always null |
| Auto SSL check when a service address changes | T-200 (branch) |
| Engine pages admins on an invalid round | T-220 (branch, migration test) |

### Notifications
| Gap | Status |
|---|---|
| Daily digest sent | missing (settings exist) |
| Shift reminder 24 h ahead | missing (core logic, no job) |
| Swap notices delivered (outbox rows written, notifier does not read them) | missing (T-260) |
| Status page subscriber mail and maintenance 24 h ahead | T-271 (branch, in review) |
| Status subscriptions by Telegram and webhook | Q-114 |
| SLO burn-rate alerts (computed only on read) | missing |
| CA certificate expiry warning 30 days ahead; "bot removed from chat" banner | partial |
| Personal rules: quiet hours, only on my shift | partial (Q-30) |
| Notifications in ru/en per recipient | done (T-264) |

### Web screens
| Gap | Status |
|---|---|
| `/maintenance` registered by two features (maintenance X4 and states) [v]: the registry rejects one, which drops /offline and /server-error | bug |
| Menu differs from the spec (no Environments, Settings, All checks entries; extra items) | partial |
| A1 overview: no `GET /overview` contract; Dozor degradation banners (X8) not wired | partial |
| A2 incident: no dependency chain with root cause, no last-error block, member names | partial |
| S3/K6 service history: `GET /services/{id}/history` not in the API; deploys are a link, not a tab | partial |
| S4/K1: a saved check cannot be edited | partial |
| G1 "All checks" list | missing |
| G3 notifications: no add-channel UI, delivery counters | partial |
| G4 integrations | Q-122 |
| S1 environment rename, archive, restore, served through local descriptors | partial |
| R1: reorder layer members, delete an override, list vacations | partial |
| P1: preview endpoint assumed, no draft/publish | partial |
| K2: traffic-found dependencies (the agent's discover.result is dropped) | partial |
| K4: certificate fields on check rows | partial |
| X7 empty states (incidents, agents, channels, search) | partial |
| O4 agent auto-discovery | partial (placeholder) |
| N2 AI summary, N3 AI postmortem draft | Q-13 |

### Mobile
| Gap | Status |
|---|---|
| Android receives no push (no FCM SDK or service): D1, D2, actions and registration never run | Q-115 (new dependency) |
| iOS critical alerts: entitlement not in the app (Apple approval) | owner |
| QR sign-in on both; Android sign-in to its own server | missing |
| Offline cache that survives a restart, "Нет связи · данные на HH:MM" banner | partial iOS, missing Android |
| Android parity: M7 onboarding, M8 test alert, M5 rule switches, M4 endpoints and silence, tablet, Wear OS | missing |
| Both: status-page update, sparkline in the incident, 24 h chart and "check now" in the service screen, calendar export | missing |
| Live Activity by push; escalation level in the push | T-313, T-312 |

### Platform
| Gap | Status |
|---|---|
| Retention per company (org_settings columns are unread); 1-minute aggregates kept 30 days, spec 400; outbox never cleaned | missing |
| Agent: `update.available` never sent, `/checks/test` through an agent | missing |
| Company-required 2FA (column exists, no endpoint or check) | missing |
| Password breach check: a short built-in list only | partial |
| Custom domain CNAME and automatic SSL | Q-67 |
| Super-admin Q5 and Dozor health Q4 run on fake data | Q-98 / T-197 |
| Q2 Terraform provider | Q-119 |
| Q1 subscription page: Telegram and webhook | Q-114 |
| English walkthrough EN1-EN5 (`Dozor - English`): EN1 overview and EN2 incident are the web panel in English (`apps/web/src/app/i18n`, English messages per feature); EN3 critical alert and EN4 incidents are the Android app in English (`values-en`), iOS waits for a Mac (T-313/T-399); EN5 status page (T-091) | done (audited 2026-12-24) |
| `архитектура и план` page: diagram, key decisions, 12-week plan, repository README. Not a product screen; its decisions live in docs/DECISIONS.md, the layout in CLAUDE.md and the package READMEs | n/a (documentation) |

## Re-audit 2026-12-21

Three read-only Opus audits (backend, web, mobile and delivery) re-checked every gap row above against `main` and walked the
spec again. Rows above that are now done: snooze route, status-page update and auto update (T-268), orphans (T-058), digest,
shift reminders, swap notices, subscriber mail, SLO burn-rate alerts, CA warning, menu, A1 overview, A2 context, S3/K6 history,
S4/K1 edit, G1 list, G3 channels, S1, P1, K4, X7, the `/maintenance` clash, Android push (T-373).

Still open, with the task that covers each:

| Gap | Task |
|---|---|
| Incident realtime events from the worker | T-378 |
| Incident linked to a deploy at opening (BL 10) | T-379 |
| Analytics on-call load | T-380 |
| Status subscriptions by Telegram and webhook (BL 7, Q1) | T-381 (after T-372) |
| Company-required 2FA | T-382 |
| Ownership transfer (BL 1); company delete | T-383; Q-121 |
| Check test through an agent, kafka/k8s/node | T-384 |
| Snooze mutes critical notices against Q-40 | T-385 |
| Engine thresholds from saved alert rules | Q-25 |
| Traffic-found dependencies (BL 2, K2) | Q-125 |
| Agent update.available and "new version" banner | T-068 (Q-63) |
| Audit log pruned after 365 days | T-329 |
| Web: panel on the real API (CSRF, X-Dozor-Org, /me/orgs) | T-374 |
| Web: HTTP check test without service_id (S4 create fails) | T-167 |
| Web R1: create a schedule, add/remove members | T-386 |
| R1 layer settings (rotation, handover, restrictions) | T-387 |
| R1 delete an override | T-367 |
| R2 policy bindings | T-388 |
| S3/S4 delete service, delete check, address per environment | T-389 |
| G1/A1 create a check, A1 link 404 | T-390 |
| O4 discovery card | T-391 |
| X1/M5 personal rules edit, Recovery switch, Telegram link, phones | T-392 |
| X6 search API | T-393 |
| Android: company header and picker, names (calls fail without it) | T-394 |
| Android M5/M7/M8 | T-395 |
| Android M4 checks, silence, run now | T-396 |
| Android offline cache and banner | T-397 |
| Android status-page update, charts, calendar | T-398 |
| Android recipient guard; D5 shift reminders channel | T-317 |
| Android QR sign-in | Q-126 -> T-403 |
| Android tablet, Wear OS | Q-127 -> T-404 |
| D4 "Позвать на помощь" | Q-128 -> T-405 |
| iOS parity (company header, token refresh, QR, ...) | T-399 (no Mac) |
| Production images, compose, backups, runbook, Helm chart publishing | T-122 |
| Repository README and `pnpm dev` | T-400 |
| AI summary and postmortem draft | T-082, T-235 (Q-13) |
| Integrations G4 | Q-122 |
