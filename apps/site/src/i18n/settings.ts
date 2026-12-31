import { text, type Localized } from './guides';

export interface SettingGroup {
  title: Localized;
  rows: readonly { names: string[]; note: Localized }[];
}

const row = (names: string, ru: string, en: string) => ({ names: names.split(' '), note: text(ru, en) });

// Descriptions only. The site never reads a deployed environment file.
export const settings: readonly SettingGroup[] = [
  {
    title: text('Запуск и адреса', 'Startup and addresses'),
    rows: [
      row('DOZOR_VERSION', 'Тег выпуска или 12 символов хеша сборки.', 'Release tag or 12-character build hash.'),
      row('DOZOR_REGIONS', 'Готовые образы используют ru. Для локальной сборки выберите ru, eu, ru,eu или eu,ru. При одном регионе выбора в интерфейсе нет. Пересоберите API и панель вместе. Параметр не перемещает данные и не создаёт независимых хранилищ.', 'Prebuilt images use ru. For local builds choose ru, eu, ru,eu or eu,ru. A single region hides the selector. Rebuild the API and panel together. This does not move data or create separate storage.'),
      row('DOZOR_IMAGE_PREFIX', 'Для сборки на сервере оставьте пустым. Для реестра укажите домен и путь до имени службы.', 'Leave empty for local builds. For a registry, specify its host and path before the service name.'),
      row('COMPOSE_PROFILES', 'Профили admin, site и proxy через запятую. Пустое значение отключает все дополнительные профили.', 'Comma-separated admin, site and proxy profiles. Leave empty to disable optional profiles.'),
      row('DOZOR_BIND', 'Привязка веб-портов. По умолчанию 127.0.0.1. Для удалённого прокси используйте частный интерфейс.', 'Web bind address. Defaults to 127.0.0.1. Use a private interface for a remote proxy.'),
      row('DOZOR_WEB_PORT DOZOR_ADMIN_PORT DOZOR_SITE_PORT', 'Порты панели, админки и сайта. По умолчанию 8080, 8082 и 8083 соответственно. Админка доступна только на 127.0.0.1.', 'Dashboard, operator and site ports. Defaults are 8080, 8082 and 8083 respectively. The operator panel binds to 127.0.0.1 only.'),
      row('DOZOR_FRONT_PREFIX', 'Первые три октета свободной подсети /24 для сети front. Сверьте адреса доверенных прокси.', 'First three octets of an unused /24 front subnet. Review the trusted proxy addresses.'),
      row('PUBLIC_APP_URL PUBLIC_SITE_URL', 'Публичные адреса панели и сайта при сборке. Изменение требует пересборки. В CI задайте их в репозитории.', 'Dashboard and site origins at build time. Rebuild to change them. Set repository variables for CI.'),
      row('PUBLIC_URL', 'HTTPS-адрес панели для ссылок в письмах, OAuth и Telegram.', 'HTTPS dashboard origin for email links, OAuth and Telegram.'),
      row('STATUS_PUBLIC_URL STATUS_OWN_HOSTS', 'HTTPS-адрес страниц статуса и список собственных имён через запятую. Без списка используется имя из адреса.', 'HTTPS status origin and comma-separated first-party hostnames. The list defaults to the origin hostname.'),
      row('STATUS_TRUSTED_PROXIES TRUSTED_PROXIES', 'Доверенные прокси статуса и API соответственно. Указывайте только адреса реальных прокси, которые передают адрес клиента.', 'Trusted proxies for status and the API respectively. Allow only actual proxies that forward the client address.'),
      row('DOZOR_APP_DOMAIN DOZOR_STATUS_DOMAIN DOZOR_ACME_EMAIL', 'Профиль proxy. Имена панели и статуса без протокола и контакт для уведомлений о сертификатах.', 'For the proxy profile, use bare dashboard and status hostnames and a certificate contact address.'),
      row('DOZOR_HTTP_PORT DOZOR_HTTPS_PORT', 'Открытые порты Caddy. По умолчанию 80 и 443.', 'Public Caddy ports, defaulting to 80 and 443.'),
    ],
  },
  {
    title: text('Хранилища и резервные копии', 'Storage and backups'),
    rows: [
      row('DOZOR_PG_SUPERUSER_PASSWORD DOZOR_PG_OWNER_PASSWORD DOZOR_PG_APP_PASSWORD DOZOR_PG_SYSTEM_PASSWORD DOZOR_PG_OPERATOR_PASSWORD', 'Отдельные пароли для обслуживания PostgreSQL, миграций, приложения, системных задач и панели оператора. Для каждого пароля хранилища используйте 32 случайных байта в hex.', 'Separate PostgreSQL passwords for maintenance, migrations, the app, system tasks and operators. Use 32 random bytes in hex per storage password.'),
      row('DOZOR_REDIS_PASSWORD DOZOR_REDIS_MAXMEMORY', 'Пароль Redis в hex и лимит памяти. По умолчанию 256mb. При переполнении запись отклоняется.', 'Redis password in hex and memory limit. The default is 256mb. Writes fail when full.'),
      row('DOZOR_RABBITMQ_ADMIN_PASSWORD DOZOR_RABBITMQ_API_PASSWORD DOZOR_RABBITMQ_WORKER_PASSWORD', 'Разные пароли RabbitMQ в hex для администратора, API и обработчика.', 'Use different hex passwords for the RabbitMQ administrator, API and worker.'),
      row('ENCRYPTION_KEY', 'Ключи для секретов компаний. Первичная запись имеет вид k1:active:<ключ>. Используйте 32 случайных байта в Base64. Сохраните ключ отдельно.', 'Keyring for company secrets. Start with k1:active:<key> using 32 random bytes encoded in Base64. Back up the key separately.'),
      row('STATUS_LINK_KEYS', 'До четырёх ключей подписки через запятую вместе с STATUS_PUBLIC_URL. Каждый ключ содержит 32 случайных байта в Base64. Подписывает первый.', 'Up to four comma-separated subscription keys alongside STATUS_PUBLIC_URL, each containing 32 random bytes in Base64. The first signs new links.'),
      row('DOZOR_BACKUP_DIR', 'Каталог дампов. По умолчанию backups в infra/prod, владелец 70:70 и права 700.', 'Dump directory. Defaults to backups under infra/prod, owned by 70:70 with mode 700.'),
      row('DOZOR_BACKUP_INTERVAL_HOURS DOZOR_BACKUP_KEEP_DAYS', 'Интервал между копиями в часах и срок хранения в днях.', 'Hours between backups and days to retain them.'),
    ],
  },
  {
    title: text('Проверки и доставка', 'Checks and delivery'),
    rows: [
      row('CLOUD_PROBE_DENY_CIDRS CLOUD_PROBE_RESOLVERS', 'Обязательный список запрещённых сетей CIDR, включая публичный IP сервера. Отдельно можно указать до четырёх DNS-резолверов. Разделитель — запятая.', 'Required CIDR deny list including the public server address. Optionally set up to four DNS resolvers. Separate entries with commas.'),
      row('WORKER_LOCATIONS WORKER_PREFETCH', 'Коды точек запуска через запятую и число неподтверждённых задач на точку от 1 до 256. Без точек облачные проверки не выполняются.', 'Comma-separated probe codes and pending jobs per probe from 1 to 256. No cloud checks run without probe codes.'),
      row('WORKER_SCHEDULER WORKER_NOTIFIER WORKER_SCHEDULED_SENDS', 'Планировщик, доставка и плановые отправки принимают on или off. Доставку задайте явно. Она нужна и для плановых отправок.', 'Set scheduling, delivery and scheduled sends to on or off. Set delivery explicitly and enable it for scheduled sends.'),
      row('WORKER_SHIFT_REMINDERS WORKER_SLO_BURN_ALERTS', 'Напоминания за 24 часа до смены и критические предупреждения по бюджету SLO. Пустые значения наследуют WORKER_SCHEDULED_SENDS. Для этих двух задач без дайджеста задайте обоим on, WORKER_SCHEDULED_SENDS=off и WORKER_NOTIFIER=on.', 'Shift reminders 24 hours in advance and critical SLO burn alerts. Empty values inherit WORKER_SCHEDULED_SENDS. To run both without a digest, set both to on, WORKER_SCHEDULED_SENDS=off and WORKER_NOTIFIER=on.'),
      row('NOTIFIER_EMAIL NOTIFIER_WEBHOOK NOTIFIER_TELEGRAM', 'При включённой доставке укажите on или off для почты, вебхуков и Telegram.', 'With delivery enabled, choose on or off for email, webhooks and Telegram.'),
      row('NOTIFIER_WEBHOOK_SCHEMES NOTIFIER_WEBHOOK_PORTS NOTIFIER_WEBHOOK_DENY_CIDRS', 'Схемы вебхуков по умолчанию ограничены HTTPS. Укажите порты через запятую, диапазоны или any и дополнительные запрещённые сети CIDR.', 'Webhook schemes default to HTTPS. Specify ports as a comma-separated list, ranges or any, and set additional blocked CIDRs.'),
      row('JANITOR_HEARTBEAT_RUNS_DAYS JANITOR_COMPANIES_PER_TICK', 'Срок хранения heartbeat в днях и размер пакета компаний при очистке.', 'Heartbeat retention in days and companies processed per cleanup batch.'),
      row('DOMAIN_REVERIFY_INTERVAL_HOURS DOMAIN_REVERIFY_GRACE_HOURS DOMAIN_REVERIFY_DENY_CIDRS', 'Интервал проверки доменов и допустимое время без подтверждения в часах, дополнительные запрещённые сети CIDR.', 'Domain recheck interval and grace period in hours, plus additional blocked CIDRs.'),
      row('DOZOR_AGENT_IMAGE DOZOR_AGENT_DOWNLOAD', 'Имя образа с версией и адрес опубликованных файлов агента для команд установки в панели.', 'Versioned image name and agent release download URL for installation commands in the dashboard.'),
    ],
  },
  {
    title: text('Почта и интеграции', 'Mail and integrations'),
    rows: [
      row('SMTP_URL MAIL_FROM', 'Строка подключения SMTP и адрес отправителя API для подтверждения регистрации и входа.', 'SMTP connection URL and API sender for sign-up verification and sign-in.'),
      row('SMTP_HOST SMTP_PORT SMTP_TLS', 'Сервер уведомлений. Для tls используйте порт 465, для starttls — 587.', 'Notification SMTP host. Use port 465 with tls or 587 with starttls.'),
      row('SMTP_USER SMTP_PASSWORD SMTP_FROM', 'Учётные данные SMTP для уведомлений задаются парой. Отдельно укажите адрес отправителя.', 'Set notification SMTP credentials together. Configure the sender separately.'),
      row('NOTIFIER_MESSAGE_ID_DOMAIN SMTP_CLIENT_NAME', 'Домен Message-ID используется и для EHLO, если имя клиента не задано.', 'The Message-ID domain doubles as the EHLO hostname when the client name is empty.'),
      row('APNS_KEY_ID APNS_TEAM_ID APNS_BUNDLE_ID APNS_PRIVATE_KEY APNS_ENVIRONMENT', 'Для iOS задайте идентификаторы ключа, команды, приложения, ключ .p8 в одну строку и среду production или sandbox.', 'For iOS, set key, team and bundle IDs, the one-line .p8 key and production or sandbox.'),
      row('FCM_SERVICE_ACCOUNT', 'Для Android задайте JSON сервисного аккаунта Firebase в одну строку в одинарных кавычках.', 'For Android, supply single-quoted, one-line Firebase service account JSON.'),
      row('TELEGRAM_BOT_TOKEN TELEGRAM_WEBHOOK_SECRET TELEGRAM_BOT_USERNAME TELEGRAM_CALLBACK_KEYS', 'Настройки общего бота. Для вебхука нужны секрет и имя без @. На новой установке оставьте устаревшие ключи кнопок пустыми.', 'Shared bot settings. Webhooks require a secret and username without @. Leave legacy callback keys empty on new installations.'),
      row('OAUTH_GITHUB_CLIENT_ID OAUTH_GITHUB_CLIENT_SECRET OAUTH_GOOGLE_CLIENT_ID OAUTH_GOOGLE_CLIENT_SECRET', 'Для каждого включённого провайдера задайте пару ID и секрета и укажите PUBLIC_URL.', 'Set both client ID and secret for each enabled provider and configure PUBLIC_URL.'),
    ],
  },
  {
    title: text('Лимиты запросов', 'Request limits'),
    rows: [
      row('RATE_LIMIT_ADDRESS_PER_MINUTE RATE_LIMIT_CALLER_PER_MINUTE', 'Запросы в минуту для адреса и для вызывающей стороны.', 'Requests per minute per address and per caller.'),
      row('CALLER_MAX_IN_FLIGHT MACHINE_MAX_IN_FLIGHT', 'Предел одновременных запросов для пользователя и машинного клиента.', 'Maximum concurrent requests for user and machine callers.'),
      row('AUTH_MAIL_PER_CLIENT_PER_HOUR AUTH_MAIL_PER_IPV6_BLOCK_PER_HOUR AUTH_MAIL_OVERFLOW_PER_HOUR', 'Запросы почты в час с адреса, блока IPv6 /48 и для новых адресов при заполнении таблицы.', 'Hourly mail requests per address, per IPv6 /48 and from new addresses when the table is full.'),
      row('AUTH_MAIL_UNCONFIRMED_PER_HOUR AUTH_MAIL_PER_ACCOUNT_PER_HOUR', 'Лимиты писем в час для неподтверждённых адресов на процесс и для подтверждённого аккаунта по типу письма.', 'Hourly mail caps for unverified recipients per process and per verified account by mail type.'),
      row('AUTH_PASSWORD_CHANGES_PER_ACCOUNT_PER_HOUR AUTH_PASSWORD_CHANGES_PER_CLIENT_PER_HOUR', 'Успешные смены пароля за час для аккаунта и адреса.', 'Successful password changes per hour per account and address.'),
      row('AUTH_MAIL_UNCONFIRMED_SLOTS AUTH_MAIL_ACCOUNT_SLOTS STATUS_MAIL_SLOTS CHANNEL_TEST_MAIL_SLOTS', 'Слоты почты для неподтверждённых адресов, аккаунтов, подписок и тестов каналов. Сумма не должна превышать 8.', 'Mail slots for unverified recipients, accounts, subscriptions and channel tests. Keep the sum at or below 8.'),
      row('STATUS_MAIL_PER_HOUR', 'Лимит писем о подписках на страницы статуса за час на процесс.', 'Hourly status subscription email cap per process.'),
    ],
  },
];
