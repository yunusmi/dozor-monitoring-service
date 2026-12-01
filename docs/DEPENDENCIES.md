# Dependency list for approval (Q-01)

CLAUDE.md requires the owner's explicit "yes" for every new dependency. Nothing below is installed yet.
"handoff" = named in the handoff (README or the architecture mockup), "proposal" = chosen by the orchestrator.

| Area | Packages | Source |
|---|---|---|
| Build | turbo, typescript, eslint, typescript-eslint, prettier, vitest, tsx, @types/node | turbo: handoff; rest: proposal |
| API | fastify, @fastify/websocket, @fastify/cookie, @fastify/rate-limit, zod | fastify, zod: handoff; plugins: proposal |
| Database | drizzle-orm, drizzle-kit, pg, @types/pg | drizzle: handoff; pg: proposal |
| Queues | bullmq, ioredis | bullmq: handoff; ioredis: proposal (required by BullMQ) |
| Auth | @node-rs/argon2, otpauth | proposal |
| Checks | undici | handoff |
| Checks in the agent | pg, ioredis, kafkajs, @kubernetes/client-node, ws | proposal |
| Notifications | nodemailer (email); Telegram, APNs and FCM over plain HTTP, no SDK | proposal |
| Web | react, react-dom, vite, @vitejs/plugin-react, @tanstack/react-query, @tanstack/react-router, @phosphor-icons/react, @fontsource/inter, qrcode | React, Vite, TanStack Query, Phosphor, Inter: handoff; the concrete packages, router and qrcode: proposal |
| Web tests | @testing-library/react, jsdom, @playwright/test, @axe-core/playwright | proposal |
| Public status page, landing | astro | handoff |
| Containers (local) | timescale/timescaledb (pg16), redis 7, axllent/mailpit | Timescale, Redis: handoff; Mailpit: proposal |
