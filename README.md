# Dozor

Dozor monitors services, routes incidents to the person on call and keeps a public status page up to date. Run checks from the server or install an outbound-only agent inside a private network. Teams can set their own schedules, escalation policies and notification channels.

[Русская документация](#русская-документация) · [Self-hosting](infra/prod/README.md) · [Documentation](https://docs.dozor.run) · [MIT license](LICENSE)

[Explore the read-only demo](https://demo.dozor.run/) · [Installation](https://docs.dozor.run/en/install/) · [API schema](https://app.dozor.run/api/v1/openapi.json)

## Getting started

- **Try the hosted service** at [app.dozor.run](https://app.dozor.run). Register, add a service and configure an HTTP check. Set a notification channel and send a test before assigning a schedule.
- **Run it yourself** with [Docker Compose](infra/prod/README.md). Configure DNS, SMTP and backups before onboarding a team. For internal endpoints, follow the [agent guide](infra/agent/README.md).
- **Develop locally** with Node, pnpm and a dedicated database slot. Follow [CONTRIBUTING.md](CONTRIBUTING.md) to start the API, worker and web panel. There is no default administrator password.

### Choose an installation method

| What you have | Where to start |
| --- | --- |
| A source checkout and Docker | Follow the [local image build](infra/prod/README.md) with an empty `DOZOR_IMAGE_PREFIX`. |
| Access to Dozor images in GitHub Container Registry (GHCR) | Authenticate with `docker login ghcr.io` and select the image tag matching your deployment files. The [Linux installer](infra/install/README.md) at [get.dozor.run](https://get.dozor.run/) is pinned to **v0.1.0-rc4**. |
| No source or registry access | Use the hosted app or try the read-only demo. |

For a local build, see [storage region settings](infra/prod/regions/README.md). Rebuild the API and web panel together. Region labels do not move data or create independent databases.

The installer script and archive are public. The images require separate read access. Review the script before running it. For upgrades use the [upgrade guide](https://docs.dozor.run/en/upgrade/).

The API and worker use PostgreSQL with TimescaleDB, Redis and RabbitMQ. Shared TypeScript packages implement incident handling, permissions and notification rules. See the [security policy](SECURITY.md) before reporting a vulnerability.

## Contributing and licenses

See the [contribution guide](CONTRIBUTING.md) and [code of conduct](CODE_OF_CONDUCT.md). The MIT license covers Dozor code, the project owner’s original design mockups under `design_handoffs/` and the Dozor logo. Third-party components retain their own licenses. The bundled Android font and icon assets have separate notices for [Inter](docs/open-source/Inter-LICENSE.txt) and [Phosphor](docs/open-source/Phosphor-LICENSE.txt).

## Русская документация

Мониторинг и дежурства для команд. Проект распространяется по [лицензии MIT](LICENSE).

![Панель Dozor (макет из дизайн-хендоффа)](design_handoffs/design_handoff_dozor/screenshots/19-прототип-1-веб-спокойно.png)

Проверка падает → инцидент (защита от флаппинга, группировка по зависимостям) → алерт дежурному → эскалация по политике →
публичная страница статуса. Интерфейс на русском, английский через ключи i18n. Спецификация продукта:
[`design_handoffs/design_handoff_dozor/`](design_handoffs/design_handoff_dozor/README.md).

## Почему Dozor

- Мониторинг и дежурства в одном инструменте: проверка нашла сбой → дежурный получил алерт → статус-страница обновилась.
- Видит внутренние Postgres, Redis, RabbitMQ и Kafka через агента без открытых портов.
- Не будит по ложным тревогам: подтверждение из нескольких точек и группировка по первопричине.
- Нативные приложения с алертами, которые пробивают «Не беспокоить» (на Android уже сейчас; на iOS — после того, как Apple
  выдаст entitlement critical alerts, см. [`apps/ios/README.md`](apps/ios/README.md)).

## Устройство

Монорепозиторий pnpm + turbo. Путь алерта: планировщик → RabbitMQ → проверка в облаке или агентом → результат в TimescaleDB →
движок инцидентов → outbox → оповещения (push, Telegram, email, webhook) → подтверждение с телефона.

| Путь | Что |
|---|---|
| `apps/api` | REST, WebSocket, шлюз агентов (NestJS) |
| `apps/worker` | планировщик, облачные проверки, движок инцидентов, эскалации, оповещения — [README](apps/worker/README.md) |
| `apps/web` | панель (React, Vite, TanStack) |
| `apps/status` | публичная страница статуса (Astro, SSR) — [README](apps/status/README.md) |
| `apps/admin`, `apps/site` | панель оператора, лендинг |
| `apps/agent` | агент в сети клиента, только исходящее WSS — упаковка в [`infra/agent`](infra/agent/README.md) |
| `apps/ios`, `apps/android` | нативные приложения — [iOS](apps/ios/README.md), [Android](apps/android/README.md) |
| `packages/core` | доменная логика без I/O — [README](packages/core/README.md) |
| `packages/database` | схема, миграции, RLS (Sequelize) — [README](packages/database/README.md) |
| `packages/*` | `contracts` (zod), `checkers`, `crypto`, `mailer`, `openapi`, `ui` |

Данные: Postgres 16 + TimescaleDB (RLS по компании), Redis 7, RabbitMQ 4. Отступления от стека макета (NestJS вместо Fastify,
Sequelize вместо Drizzle, RabbitMQ вместо BullMQ) записаны в [`docs/DECISIONS.md`](docs/DECISIONS.md).

## Локальная разработка

Нужны Node.js 26.15.1 (`.nvmrc`; минимум в `engines` — `>=26.15.1`), pnpm 9.15 (поле `packageManager`), Docker с Compose. Команды — из корня репозитория.

Общий стенд запускайте и останавливайте только из основного checkout, не из рабочих копий (worktree) агентов.

```sh
pnpm install --frozen-lockfile
docker compose -p dozor-dev -f dev.compose.yml up -d --wait   # Postgres + TimescaleDB, Redis, RabbitMQ, Mailpit
pnpm dev                                                       # api, worker и web
# панель → http://127.0.0.1:5173 · API → http://127.0.0.1:3000 (панель проксирует /api и /ws)
```

Перед первым `pnpm dev`:

1. **Слот.** Порты, роли и пароли разработки — в [`infra/dev/README.md`](infra/dev/README.md). Слот создаётся всегда:
   `sh infra/dev/db.sh create <slot>` даёт базу `dozor_<slot>` и vhost и пользователя RabbitMQ `slot_<slot>`. RabbitMQ нужен
   обязательно: worker не стартует без `AMQP_URL`, годного пользователя по умолчанию нет, а администратор `dozor_admin`
   приложениям запрещён. В `AMQP_URL` из шаблона замените `<slot>` на имя своего слота (во всех трёх местах).
   Никогда не запускайте `down -v`: он удаляет данные всех слотов.
2. **Переменные.** `pnpm dev` читает только `.env` в корне (если он есть; переменные оболочки важнее), и этот файл получают
   все три процесса — так задумано только для разработки. Начните с [`.env.example`](.env.example) и перенесите в тот же
   корневой `.env` нужные строки из [`apps/api/.env.example`](apps/api/.env.example) и
   [`apps/worker/.env.example`](apps/worker/.env.example); каждая переменная описана в шаблонах. Отдельно запускаемым
   приложениям нужны свои шаблоны, например [`apps/status/.env.example`](apps/status/.env.example).
   - `ENCRYPTION_KEY` в шаблоне нарочно непригоден — API не стартует, пока вы не впишете свой ключ. `openssl rand -base64 32`
     даёт только часть после `k1:active:`, сам префикс остаётся.
   - Для регистрации нужны `SMTP_URL` (SMTP-порт Mailpit; без него письма с кодами не уходят) и `PUBLIC_URL` (адрес панели
     для ссылок в письмах).
   - Для разработки задайте `HOST=127.0.0.1` (по умолчанию API слушает `0.0.0.0`, то есть всю сеть) и вместе с ним
     `TRUSTED_PROXIES=127.0.0.1` (прокси панели), иначе API предупреждает при старте.
3. **Миграции** (роль `dozor_owner`; эта команда `.env` не читает, переменная — из оболочки). В Git Bash или другой POSIX-оболочке:
   `DATABASE_MIGRATION_URL=<url> pnpm --filter @dozor/database db:migrate`; в PowerShell:
   `$env:DATABASE_MIGRATION_URL = '<url>'; pnpm --filter @dozor/database db:migrate`. Демо-данные без учётных записей для
   входа: `db:seed` с `NODE_ENV=development`; сидер откажется, если в базе уже есть другая компания (подробности в
   [`packages/database/README.md`](packages/database/README.md)).

`pnpm dev` запускает `dev`-скрипты `@dozor/api`, `@dozor/worker` и `@dozor/web` через turbo (`--env-mode=loose`: строгий режим
turbo не передал бы переменные приложениям). Остальные приложения — по отдельности: `pnpm --filter @dozor/status dev`,
`pnpm --filter @dozor/admin dev`, `pnpm --filter @dozor/site dev`, `pnpm --filter @dozor/agent dev`.

Проверки:

```sh
pnpm lint && pnpm typecheck && pnpm test   # CI (.github/workflows/ci.yml) запускает lint и typecheck, тесты с --concurrency=1 и build
pnpm format:check
pnpm harness:test                          # тесты агентной обвязки
node scripts/harness/gate.mjs run          # гейт качества
node e2e/run.mjs                           # Playwright на локальном стенде, см. e2e/README.md
```

## Доступ

Учётной записи и пароля по умолчанию нет — ни при свежей установке, ни в демо-данных. Первый владелец появляется обычной
регистрацией:

1. `/signup` в панели (`POST /api/v1/auth/signup`): почта и пароль.
2. Код подтверждения приходит письмом через `SMTP_URL` (на стенде — в веб-интерфейсе Mailpit, порт в `infra/dev/README.md`).
   Без `SMTP_URL` письмо не отправляется: API только пишет в журнал `auth.mail_not_configured`, и регистрацию не завершить.
3. После подтверждения онбординг создаёт компанию (`POST /api/v1/orgs`); создатель становится её владельцем. Остальных
   приглашают из панели.

## Деплой

[Демо](https://demo.dozor.run/) · [Веб-документация](https://docs.dozor.run/) · [Установка](https://docs.dozor.run/install/) · [Обновление и откат](https://docs.dozor.run/upgrade/)

[Установщик Linux](infra/install/README.md) на [get.dozor.run](https://get.dozor.run/) устанавливает **v0.1.0-rc4**. Скрипт и архив доступны всем, для скачивания образов нужны отдельные права чтения в GHCR и вход через `docker login ghcr.io`. Если у вас есть исходники, можно собрать образы локально с пустым `DOZOR_IMAGE_PREFIX`.

Ставит и обновляет сервер владелец, вручную: [`infra/prod/README.md`](infra/prod/README.md) — один сервер на Docker Compose,
обновление, резервные копии, восстановление, откат, первая учётная запись. Агент в сети клиента (Docker, Helm, Linux-файл):
[`infra/agent/README.md`](infra/agent/README.md).

## Документы

- [`docs/STATUS.md`](docs/STATUS.md) — где проект сейчас; [`TASKS.md`](TASKS.md) — снимок задач (генерируется из `.claude/tasks/roadmap.json`).
- [`docs/DECISIONS.md`](docs/DECISIONS.md) — журнал решений; [`docs/OWNER_QUESTIONS.md`](docs/OWNER_QUESTIONS.md) — открытые вопросы.
- [`CLAUDE.md`](CLAUDE.md) — правила работы и агентная обвязка (`.claude/`, `scripts/harness/`).
