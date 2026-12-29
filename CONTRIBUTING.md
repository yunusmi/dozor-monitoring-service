# Contributing to Dozor

Start from an up-to-date main branch. Make a topic branch for one change. Before working on an issue, describe the user-visible outcome and any compatibility concerns. For automated tasks, see [AGENTS.md](AGENTS.md) for path ownership and review.

## Local development

Use the Node version in `.nvmrc`, pnpm 9.15.0 and Docker Compose. From the repository root on a workstation you control, run:

```sh
pnpm install --frozen-lockfile
docker compose -p dozor-dev -f dev.compose.yml up -d --wait
sh infra/dev/db.sh create local
```

On an existing shared stand, skip starting the stack. Choose an unused slot instead of `local`. Follow the [dev stand guide](infra/dev/README.md) to connect to its database and RabbitMQ vhost. Copy the root environment example to the ignored `.env` file at the repository root and add the API and worker settings from their examples. Generate your own encryption key. Configure Mailpit for verification mail and use the panel URL for links. Use the slot owner's migration URL in the shell for the migration command.

```sh
pnpm --filter @dozor/database db:migrate
pnpm dev
```

Open http://127.0.0.1:5173 and register a test account. The development stack shares volumes across worktrees. Never delete the shared volumes.

## Before submitting

Add a deterministic regression test that fails without the change. Use fake transports and synthetic data for notifications. Run the affected package tests, then run:

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

For documentation changes, run `node --test docs/open-source/license.test.mjs docs/open-source/audit.test.mjs`. For changes to the site, build and check both languages using the [static site guide](infra/prod/site/README.md).

For changes to storage or permissions, follow the [database test guide](packages/database/README.md) with disposable slots. For browser flows see [e2e](e2e/README.md). Include Russian and English UI strings and check both themes.

Use small commits with an imperative subject and an issue reference. Open a PR against main, explain how to reproduce the original problem, list the checks you ran and call out any skipped checks or migrations. Attach redacted screenshots for visual changes. Wait for independent review before merging. See [SECURITY.md](SECURITY.md) for private reporting.
