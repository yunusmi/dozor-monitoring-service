# Dependency list (Q-01): approved by the owner on 2026-12-01

CLAUDE.md requires the owner's explicit "yes" for every new dependency. The list below is approved; a package beyond it needs a separate yes.
"handoff" = named in the handoff (README or the architecture mockup), "proposal" = chosen by the orchestrator.

| Area | Packages | Source |
|---|---|---|
| Build | turbo, typescript, eslint, typescript-eslint, prettier, vitest, tsx, @types/node | turbo: handoff; rest: proposal |
| API | @nestjs/{common,core,platform-express,websockets,platform-ws,throttler,testing}, express, cookie-parser, reflect-metadata, rxjs, their @types, zod | NestJS + Express: owner, 2026-12-01, instead of Fastify; exact list confirmed by the owner the same day (rxjs and reflect-metadata are required by Nest, testing is for tests); zod: handoff |
| Database | drizzle-orm, drizzle-kit, pg, @types/pg | drizzle: handoff; pg: proposal |
| Queues | bullmq, ioredis | bullmq: handoff; ioredis: proposal (required by BullMQ) |
| Auth | @node-rs/argon2, otpauth | proposal |
| Checks | undici | handoff |
| Checks in the agent | pg, ioredis, @kubernetes/client-node, ws (kafkajs dropped by the owner on 2026-12-01) | proposal |
| Notifications | nodemailer (email); Telegram, APNs and FCM over plain HTTP, no SDK | proposal |
| Web | react, react-dom, vite, @vitejs/plugin-react, @tanstack/react-query, @tanstack/react-router, @phosphor-icons/react, @fontsource/inter, qrcode | React, Vite, TanStack Query, Phosphor, Inter: handoff; the concrete packages, router and qrcode: proposal |
| Web tests | @testing-library/react, jsdom, @playwright/test, @axe-core/playwright | proposal |
| Public status page, landing | astro, @astrojs/node | status page: handoff ("Astro / SSR"); landing and the node adapter: proposal, approved |
| Bundling | esbuild (API image, agent binary) | proposal, approved |
| Types | @types/* of the packages above | proposal, approved |
| Containers (local) | timescale/timescaledb (pg16), redis 7, axllent/mailpit | Timescale, Redis: handoff; Mailpit: proposal |
