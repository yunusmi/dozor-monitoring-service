import type { Locale } from './index';

export const guidePaths = ['', 'install', 'configuration', 'upgrade', 'backup', 'agent'] as const;
export type Guide = (typeof guidePaths)[number];
export type Localized = Readonly<Record<Locale, string>>;
export const text = (ru: string, en: string): Localized => ({ ru, en });
type Step = { title: Localized; body: Localized; command?: string };
type Article = { title: Localized; intro: Localized; steps: readonly Step[] };

const lifecycle = './dozor.sh check\n./dozor.sh up\n./dozor.sh smoke';
export const guides: Record<Guide, Article> = {
  '': {
    title: text('Dozor на своём сервере', 'Self-hosting Dozor'),
    intro: text('Начните с чистого сервера или выберите инструкцию для уже работающей установки.', 'Start on a fresh server or choose a guide for an existing installation.'),
    steps: [],
  },
  install: {
    title: text('Установка', 'Installation'),
    intro: text('Подготовьте Linux x86_64 или arm64, Docker Engine 26+, Compose 2.30+, git, curl и openssl. Для пробного запуска хватит 2 vCPU, 4 ГБ памяти и 40 ГБ на SSD.', 'Use Linux x86_64 or arm64, Docker Engine 26+, Compose 2.30+, git, curl and openssl. Start a trial with 2 vCPUs, 4 GB of memory and 40 GB of SSD space.'),
    steps: [
      {
        title: text('Выберите способ установки', 'Choose an installation method'),
        body: text('Далее описана установка из исходников. Если у вас есть доступ к закрытым образам в GHCR, можно вместо неё использовать установщик get.dozor.run для v0.1.0-rc4. Сначала скачайте и проверьте скрипт, затем выполните docker login ghcr.io. Скрипт и архив общедоступны, образы требуют права на чтение.', 'The steps below use a source checkout. If you have read access to private GHCR images, you can instead use the installer at get.dozor.run for v0.1.0-rc4. Download and review the script first, then run docker login ghcr.io. The script and archive are public. Image access is separate.'),
      },
      {
        title: text('Если выбрали установщик', 'If using the installer'),
        body: text('Запустите скачанный скрипт под отдельным пользователем с доступом к Docker. Первый запуск создаёт каталог $HOME/dozor и останавливается для настройки. Заполните CLOUD_PROBE_DENY_CIDRS, PUBLIC_URL, MAIL_FROM и SMTP_URL в infra/prod/environment внутри этого каталога. Подготовьте infra/prod/backups с владельцем 70:70 и правами 0700. Повторите запуск того же скрипта. По умолчанию доступ локальный. Для внешнего доступа настройте DNS, прокси и TLS отдельно. Дальнейшие шаги относятся к установке из исходников.', 'Run the downloaded script as a dedicated user with Docker access. The first run creates $HOME/dozor and stops for configuration. In that directory, fill in CLOUD_PROBE_DENY_CIDRS, PUBLIC_URL, MAIL_FROM and SMTP_URL in infra/prod/environment. Create infra/prod/backups with owner 70:70 and mode 0700. Run the same script again. Access defaults to loopback. Configure DNS, a proxy and TLS separately for external access. The remaining steps apply to source installations.'),
      },
      {
        title: text('Подготовьте домены и рабочий каталог', 'Prepare DNS and the working directory'),
        body: text('Направьте имена панели и статуса на сервер. Для встроенного Caddy освободите порты 80 и 443. В проверенной копии исходников выбранного выпуска выполните команды ниже один раз.', 'Point the dashboard and status hostnames at the server. Free ports 80 and 443 for the bundled Caddy proxy. Run these commands once in a verified checkout of the chosen release.'),
        command: 'cd infra/prod\numask 077\ncp -n environment.example environment\nchmod 600 environment\nmkdir -p backups\nsudo chown 70:70 backups\nsudo chmod 700 backups',
      },
      {
        title: text('Заполните environment', 'Complete the environment file'),
        body: text('Включите профиль proxy. Задайте домены и адрес для сертификатов. Заполните пароли хранилищ, ENCRYPTION_KEY, CLOUD_PROBE_DENY_CIDRS, PUBLIC_URL, STATUS_PUBLIC_URL, STATUS_LINK_KEYS, SMTP_URL и MAIL_FROM. Укажите WORKER_LOCATIONS, включите WORKER_NOTIFIER и явно задайте каналы NOTIFIER_EMAIL, NOTIFIER_WEBHOOK и NOTIFIER_TELEGRAM. Для почтовых уведомлений заполните SMTP_* и NOTIFIER_MESSAGE_ID_DOMAIN. Сохраните защищённую копию файла вне сервера.', 'Enable the proxy profile. Set hostnames and the certificate contact address. Fill in storage passwords, ENCRYPTION_KEY, CLOUD_PROBE_DENY_CIDRS, PUBLIC_URL, STATUS_PUBLIC_URL, STATUS_LINK_KEYS, SMTP_URL and MAIL_FROM. Set WORKER_LOCATIONS, enable WORKER_NOTIFIER and explicitly set NOTIFIER_EMAIL, NOTIFIER_WEBHOOK and NOTIFIER_TELEGRAM. For email alerts configure SMTP_* and NOTIFIER_MESSAGE_ID_DOMAIN. Keep a protected copy of the file off the server.'),
      },
      {
        title: text('Получите образы', 'Prepare images'),
        body: text('Если нужны свои регионы, задайте DOZOR_REGIONS до сборки. Для локальной сборки оставьте DOZOR_IMAGE_PREFIX пустым и запустите ./dozor.sh build в чистой рабочей копии. Запишите напечатанный тег в DOZOR_VERSION. Для готовых образов укажите префикс своего реестра и тег выпуска, войдите в реестр и выполните ./dozor.sh pull.', 'Set DOZOR_REGIONS before building if you need custom regions. To build locally leave DOZOR_IMAGE_PREFIX empty, run ./dozor.sh build in a clean checkout and set DOZOR_VERSION to the printed tag. For prebuilt images set the registry prefix and release tag, authenticate with the registry and run ./dozor.sh pull.'),
      },
      {
        title: text('Запустите службы', 'Start the services'),
        body: text('Дождитесь успешной проверки. Откройте панель по HTTPS, зарегистрируйтесь и проверьте, что пришёл код подтверждения. Если письма нет, проверьте настройки SMTP API.', 'Wait for the smoke test to pass. Visit the dashboard over HTTPS, sign up and look for the verification code. Check the API SMTP settings if the message does not arrive.'),
        command: lifecycle,
      },
    ],
  },
  configuration: {
    title: text('Настройки', 'Configuration'),
    intro: text('Меняйте infra/prod/environment с правами 600. Заключайте значения со знаком $ в одинарные кавычки. Свежие настройки применяются командами ./dozor.sh check и ./dozor.sh up. Смена паролей действующих БД требует отдельной процедуры из раздела 9 в infra/prod/README.md.', 'Edit infra/prod/environment with permissions 600. Single-quote values containing $. Run ./dozor.sh check and ./dozor.sh up to apply changes. To rotate live database credentials, follow the separate procedure in section 9 of infra/prod/README.md.'),
    steps: [],
  },
  upgrade: {
    title: text('Обновление и откат', 'Upgrades and rollback'),
    intro: text('Перед обновлением проверьте совместимость схемы с предыдущей версией. Выполняйте команды в infra/prod.', 'Check whether the new schema supports the previous release before upgrading. Run the commands in infra/prod.'),
    steps: [
      {
        title: text('Сохраните текущее состояние', 'Record the current state'),
        body: text('Запишите прежний DOZOR_VERSION, сохраните environment отдельно и сделайте резервную копию. Убедитесь, что новый файл .dump не пуст и читается.', 'Record the previous DOZOR_VERSION, store environment separately and create a backup. Check that the new .dump file is readable and non-empty.'),
        command: './dozor.sh backup',
      },
      {
        title: text('Примените выпуск', 'Apply the release'),
        body: text('Обновите файлы установки до выбранной ревизии. Задайте новый DOZOR_VERSION и выполните ./dozor.sh pull для реестра. При локальной сборке сначала выполните ./dozor.sh build и возьмите тег из вывода. Запуск применяет миграции. После проверки откройте публичные адреса панели и страницы статуса.', 'Update installation files to the chosen revision. Set the new DOZOR_VERSION and run ./dozor.sh pull for registry images. For local builds run ./dozor.sh build first and use its output tag. Startup applies migrations. After the smoke test, visit the public dashboard and status URLs.'),
        command: lifecycle,
      },
      {
        title: text('Если приложение не запускается', 'If startup fails'),
        body: text('Сохраните диагностику. При совместимой схеме верните прежний тег и повторите up и smoke. Если выпуск требует отмены миграции, сначала сохраните копию и следуйте разделу 7 в infra/prod/README.md на новой версии. Автоматический откат схемы может уничтожить данные.', 'Preserve diagnostics. For a compatible schema, restore the previous tag and repeat up and smoke. If the release requires reversing a migration, back up first and follow section 7 of infra/prod/README.md while still on the new version. Blind schema rollback can destroy data.'),
      },
    ],
  },
  backup: {
    title: text('Резервные копии', 'Backups'),
    intro: text('Храните дампы и ключи в защищённых хранилищах вне сервера. Для расшифровки данных нужен исходный ENCRYPTION_KEY.', 'Keep dumps and keys in protected off-server storage. You need the original ENCRYPTION_KEY to decrypt stored data.'),
    steps: [
      {
        title: text('Создайте копию', 'Create a backup'),
        body: text('В infra/prod проверьте расписание, место на диске и права каталога DOZOR_BACKUP_DIR. После запуска убедитесь, что появился свежий непустой .dump. Передайте копию в отдельное защищённое хранилище.', 'In infra/prod check the schedule, disk space and permissions on DOZOR_BACKUP_DIR. Confirm that a fresh, non-empty .dump appears and copy it to separate protected storage.'),
        command: './dozor.sh backup',
      },
      {
        title: text('Проверьте восстановление', 'Test recovery'),
        body: text('Замените имя файла на своё. Убедитесь, что имя dozor_check свободно. Второй аргумент направляет восстановление в пробную базу. Без него операция заменяет рабочую базу. Сверьте таблицы и время последних записей перед плановым восстановлением.', 'Substitute your dump filename. Check that the dozor_check database name is free. The second argument directs the restore to a test database. Omitting it replaces the live database. Verify tables and recent record dates before scheduling a live restore.'),
        command: './dozor.sh restore dozor-20261221T030000Z.dump dozor_check',
      },
    ],
  },
  agent: {
    title: text('Установка агента', 'Installing an agent'),
    intro: text('Агент проверяет внутренние сервисы через одно исходящее WSS-соединение с Dozor. Открывать входящие порты не требуется.', 'The agent checks internal services using one outbound WSS connection to Dozor. No inbound ports are required.'),
    steps: [
      {
        title: text('Подготовьте доступ', 'Prepare access'),
        body: text('Добавьте агента в панели и сохраните его токен в файле dozor-agent.token с правами 600. Не вставляйте токен в командную строку. Передайте владение пользователю образа.', 'Add an agent in the dashboard and save its token in dozor-agent.token with permissions 600. Keep the token out of command history. Give the image user ownership.'),
        command: 'sudo chown 65532:65532 dozor-agent.token',
      },
      {
        title: text('Запустите проверенный образ', 'Run a verified image'),
        body: text('Инструкция get.dozor.run/agent доступна без авторизации. Для закрытого образа нужны права чтения и вход в реестр. Задайте AGENT_IMAGE с точным тегом или дайджестом вашего образа. Замените адрес панели и пример подсети. В DOZOR_ALLOW_CIDRS перечислите только сети, которые нужно проверять.', 'The guide at get.dozor.run/agent is public. Private images require registry sign-in and read access. Set AGENT_IMAGE to your image with a pinned version or digest. Replace the sample dashboard address and subnet. Limit DOZOR_ALLOW_CIDRS to the networks that checks actually need.'),
        command: ['docker run -d --name dozor-agent --restart=always', '  --read-only --cap-drop=ALL --security-opt no-new-privileges', '  -v "$PWD/dozor-agent.token:/run/secrets/dozor_token:ro"', '  -e DOZOR_URL=https://app.dozor.run', '  -e DOZOR_TOKEN_FILE=/run/secrets/dozor_token', '  -e DOZOR_ALLOW_CIDRS=10.10.1.0/24', '  "$AGENT_IMAGE"'].join(' \\' + '\n'),
      },
      {
        title: text('Проверьте связь', 'Verify connectivity'),
        body: text('В панели дождитесь подключения и запустите проверку разрешённого адреса. Для частного центра сертификации смонтируйте сертификат PEM только для чтения и укажите DOZOR_CA_FILE.', 'Wait for the agent to appear online and run a check against an allowed address. For a private certificate authority, mount the PEM certificate read-only and set DOZOR_CA_FILE.'),
      },
    ],
  },
};
