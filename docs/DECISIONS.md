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

Open product questions are not decided here: see `questions` in `.claude/tasks/roadmap.json` (Q-01 ... Q-26).
