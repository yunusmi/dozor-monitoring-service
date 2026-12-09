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
| Mobile EN3/EN4 screens, the architecture page | not audited |
