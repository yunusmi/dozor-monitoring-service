# AI module (T-082, Q-13)

The AI providers of the API process, global (`AI_PROVIDERS`), used by the incidents module for the postmortem draft
(`POST /incidents/{id}/postmortem/draft`, T-235) and for the AI state of `Incident.ai_summary`. The summary itself is built by the worker
(`apps/worker/src/ai`). The shared code (providers, prompts, cleaning, the data of one incident) is `@dozor/contracts/incidents/ai`.

## Providers (Q-13, owner 2026-12-23)

| Region | Provider | Variables (names only; values live in `.env`) |
|---|---|---|
| `ru` | YandexGPT, Foundation Models text completion, `Api-Key` auth | `YANDEX_GPT_API_KEY`, `YANDEX_GPT_FOLDER_ID`, optional `YANDEX_GPT_MODEL` (default `yandexgpt/latest`), `YANDEX_GPT_BASE_URL` |
| `eu` | Claude, Anthropic Messages API (`anthropic-version: 2026-10-21`) | `ANTHROPIC_API_KEY`, optional `ANTHROPIC_MODEL` (default `claude-sonnet-5-5`), `ANTHROPIC_BASE_URL` |
| both | fake (development only, ignored in production) | `AI_FAKE_PROVIDER=on` |

Plain HTTP with the global `fetch`, no SDK, no new dependency. A region without its keys has no provider: its AI is off. A variable set
wrong (an http base URL, a key without its folder) turns its region off and is named once at start (`ai.settings_ignored`, never a value).
For the current Claude models the request asks for low effort and the server-side refusal fallback (`fallbacks: "default"`, beta header
`server-side-fallback-2026-07-01`); another model gets neither.

## State of a company (`providers.ts` aiState)

`orgs.ai_enabled` must be exactly true (else `company_off`, which wins), and the region must have a provider (else `not_configured`).
GET `/incidents` and GET `/incidents/{id}` answer it in `ai_summary` (`{state: 'unavailable', reason}`), so the clients hide their AI
controls; the draft answers 403 `forbidden` with a message starting `ai_unavailable:` (the contract has no `ai_unavailable` code yet).
