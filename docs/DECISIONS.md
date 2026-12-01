# Decisions

| Date | Decision | Why | By |
|---|---|---|---|
| 2026-12-01 | Product decisions of the owner are listed in the handoff `CONTEXT.md` (accepted decisions) | single source | owner |
| 2026-12-01 | API modules, web features and core domains are separate directories discovered without a shared registry | parallel agents get disjoint `owns` | orchestrator, technical |
| 2026-12-01 | `packages/core` has no dependencies and its tests run under `node --experimental-strip-types` | work can start before the dependency list is approved (Q-01); logic is testable without a database | orchestrator, technical |
| 2026-12-01 | `design_handoffs/**` added to `gate.noCheck` | reference mockups, not product code; the gate was red because of them | orchestrator, technical |
| 2026-12-01 | Dependencies of docs/DEPENDENCIES.md approved (Q-01); Docker Desktop may be started for local containers of this project; T-005 may be unblocked once the independent review accepts it | asked in chat | owner |
| 2026-12-01 | API on NestJS (Express platform) and TypeScript instead of Fastify | owner's request in chat; overrides the handoff | owner |
| 2026-12-01 | Up to 8 agents in parallel (was 4), provided they do not interfere | asked in chat | owner |
| 2026-12-01 | Until Q-02 is answered executors follow the .md documents over the mockups; open questions are parameters | working rule, not a product decision | orchestrator, technical |
| 2026-12-01 | Exact NestJS package list, esbuild, @astrojs/node and @types approved; T-005 may be reworked (I1-I3); the stray file x...HEAD removed with the owner's yes | asked in chat | owner |
| 2026-12-01 | Agents never edit the harness: T-002, T-005, T-007 are done by the orchestrator in the main session; limit raised to 10 so that they do not take slots of product agents | guard rule G-HARNESS; the owner allowed more agents if they do not interfere | orchestrator, technical |
| 2026-12-01 | With confirmations off, commands the guard cannot verify are denied (G-INDIRECT, G-HARNESS-ENV, G-GIT-CONFIG); the leftovers .claude/scratch_fix.cjs and worktree agent-af50125504401de56 removed | asked in chat | owner |
| 2026-12-01 | Guard probes are not put on command lines and a blocked one is not reissued in parts: Windows Defender blocked such a command of the T-002 reviewer at 16:38; the reviewer was stopped | an antivirus block is a refusal like any other (CLAUDE.md) | orchestrator |
| 2026-12-01 | Dozor monitors Kafka and RabbitMQ (an earlier reading "Kafka is dropped" was the orchestrator's mistake). Internal queues: RabbitMQ instead of BullMQ; due times, escalation timers and retries are rows in Postgres, the broker only distributes work; Redis stays for WebSocket and locks. kafkajs and @testing-library/dom stay | asked and answered in chat | owner |
| 2026-12-01 | An incident closes when the failure is no longer confirmed by the required number of locations (Q-43). A critical failure inside an acknowledged or less severe incident wakes once per newly failed check, without repeats (Q-28). The block of T-012 is lifted, one more round by a stronger model | asked in chat | owner |
| 2026-12-01 | On-call: the newer override wins, manual or swap (Q-44). Heartbeat token: hash plus encrypted copy (Q-42). The block of T-013 is lifted | asked in chat | owner |
| 2026-12-01 | Review budget: a third round by a stronger model is allowed in advance for T-011, T-014, T-015, T-016 if critical findings remain; after the third round the owner is asked again | asked in chat | owner |
| 2026-12-01 | Apps bundle the @dozor/* workspace sources with esbuild into one CJS file (dist/main.cjs, dist/agent.cjs); native or optional modules stay external and are the only ones installed in the image; no TypeScript at run time | Node 22 does not strip types under node_modules; proven by T-020 with a bundle run outside the workspace | orchestrator, technical |
| 2026-12-01 | ORM: Sequelize with sequelize-cli for migrations and seeders instead of Drizzle of the handoff. Every query to tenant data runs in a transaction with app.org_id; RLS and Timescale parts are plain SQL in migrations | owner's choice in chat | owner; the two conditions: orchestrator, technical, shown to the owner |
| 2026-12-01 | Regions, schedules, roles, limited access, tokens and addresses: sixteen points accepted as proposed, see the answers of Q-10, Q-32, Q-34, Q-39 in roadmap.json. Deviations from the handoff: API.md has one address with the region taken from the company, now ru.dozor.dev and eu.dozor.dev | asked in chat, "yes to all" | owner |
| 2026-12-01 | @astrojs/check, eslint-plugin-react and eslint-plugin-react-hooks approved | asked in chat | owner |
| 2026-12-01 | Check results: Timescale hypertable without RLS, the app role reads only security-barrier views filtered by app.org_id (Q-49 a), to be proven on the stand before T-023 builds on it. The local volume dozor-dev_pgdata may be deleted (Q-50) | RLS on a hypertable excludes compression and aggregates and is bypassed through chunks (proven by T-021) | owner |
| 2026-12-01 | One heavy process per agent; mutation runs in one thread; at most 8 tasks in progress (was 12) | 48 node processes at 100% CPU made Docker and timing tests unusable | orchestrator, technical |
| 2026-12-01 | Limited access: what may be seen and changed (Q-51), notification fallbacks and limits (Q-52), see roadmap.json | asked in chat, "as you advise" | owner |
| 2026-12-01 | Tasks accepted by the review but without a complete gate proof (the YAML check is skipped on this machine) are CONFIGURED, not VERIFIED | the gate proof must not be waived silently | orchestrator, technical |

Open product questions are not decided here: see `questions` in `.claude/tasks/roadmap.json` (Q-01 ... Q-52).
