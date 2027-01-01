// Privacy policy and terms of the dozor.run cloud (T-511, DZ-06). Published as a draft (owner, docs/DECISIONS.md 2027-01-01) from screen W3
// of the handoff; every statement describes what the code does today, see the T-511 report for the file and line behind each one. Change
// the code first, then this text. Tokens in a paragraph: {contact} becomes the mail link, {privacy} and {terms} the link to that page.
import { text, type Localized } from './guides';

export const legalDocs = ['privacy', 'terms'] as const;
export type LegalDoc = (typeof legalDocs)[number];

export const LEGAL_CONTACT = 'contact@dozor.run';
/** The date the current text took effect, ISO (for the time element) and as printed. */
export const LEGAL_EFFECTIVE = '2027-01-01';

function effectiveDate(locale: 'ru-RU' | 'en-GB'): string {
  const format = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  return format.formatToParts(new Date(LEGAL_EFFECTIVE))
    .filter(({ type }) => type !== 'literal')
    .map(({ value }) => value)
    .join(' ');
}

export type LegalBlock =
  | { readonly kind: 'p'; readonly text: Localized }
  | { readonly kind: 'dl'; readonly rows: readonly { readonly term: Localized; readonly value: Localized }[] };

export interface LegalSection {
  readonly id: string;
  readonly title: Localized;
  readonly body: readonly LegalBlock[];
}

export interface LegalPageText {
  readonly title: Localized;
  readonly description: Localized;
  readonly intro: Localized;
  readonly sections: readonly LegalSection[];
}

const p = (ru: string, en: string): LegalBlock => ({ kind: 'p', text: text(ru, en) });
const row = (termRu: string, termEn: string, valueRu: string, valueEn: string) => ({ term: text(termRu, termEn), value: text(valueRu, valueEn) });

export const legalUi = {
  draft: text(`Черновик, действует с ${effectiveDate('ru-RU')}`, `Draft, effective ${effectiveDate('en-GB')}`),
  nav: text('Правовые документы', 'Legal documents'),
  contents: text('Содержание', 'Contents'),
  links: {
    privacy: text('Политике конфиденциальности', 'Privacy Policy'),
    terms: text('Условиях использования', 'Terms of Use'),
  },
  navTitles: {
    privacy: text('Конфиденциальность', 'Privacy'),
    terms: text('Условия', 'Terms'),
  },
} as const;

export const legal: Record<LegalDoc, LegalPageText> = {
  privacy: {
    title: text('Политика конфиденциальности', 'Privacy Policy'),
    description: text(
      'Какие данные хранит облако Dozor на dozor.run, где и сколько, кто их видит и каким сторонним сервисам они передаются.',
      'What data the Dozor cloud at dozor.run stores, where and for how long, who can see it and which third-party services receive it.',
    ),
    intro: text(
      'Здесь описано, как облако Dozor на dozor.run обращается с данными сейчас. Это черновик: окончательный текст появится после проверки юристом.',
      'This page describes how the Dozor cloud at dozor.run handles data today. It is a draft: the final text will follow a legal review.',
    ),
    sections: [
      {
        id: 'data',
        title: text('Какие данные мы храним', 'What data we store'),
        body: [
          p(
            'Аккаунт: почта, имя, язык и часовой пояс. Пароль хранится только в виде хеша argon2id. Секрет второго фактора (TOTP) хранится зашифрованным AES-256-GCM, коды восстановления — только в виде HMAC-SHA256 с ключом сервера. При входе через GitHub или Google мы храним идентификатор аккаунта у этого провайдера.',
            'Account: email address, name, language and time zone. The password is stored only as an argon2id hash. The second-factor (TOTP) secret is stored encrypted with AES-256-GCM, and recovery codes only as HMAC-SHA256 values keyed by the server. If you sign in with GitHub or Google, we store your account identifier at that provider.',
          ),
          p(
            'Сеансы входа: адрес IP, браузер или устройство и время последнего действия. Адрес IP, с которого создана компания, хранится отдельно для защиты от злоупотреблений.',
            'Sign-in sessions: IP address, browser or device, and the time of last activity. The IP address a company was created from is kept separately to protect against abuse.',
          ),
          p(
            'Данные компании: участники и роли, сервисы и окружения, настройки проверок, результаты проверок, инциденты, дежурства, каналы уведомлений, статус-страницы и их подписчики, журнал действий.',
            'Company data: members and roles, services and environments, check settings, check results, incidents, on-call schedules, notification channels, status pages and their subscribers, and the activity log.',
          ),
          p(
            'Контакты для уведомлений: почта, аккаунт Telegram и токены push-уведомлений ваших устройств.',
            'Notification contacts: email address, Telegram account and push notification tokens of your devices.',
          ),
          p('Платёжных данных нет: сервис бесплатный.', 'There is no payment data: the service is free.'),
        ],
      },
      {
        id: 'location',
        title: text('Где хранятся данные', 'Where data is stored'),
        body: [
          p(
            'Сервер dozor.run находится во Франкфурте (Германия). На этом сервере хранятся база данных и локальные резервные копии. Каждые 30 минут резервные копии базы также копируются в закрытый бакет Cloudflare R2, где хранятся 14 дней. Запросы к сайтам Dozor проходят через Cloudflare, см. раздел о сторонних сервисах.',
            'The dozor.run server is in Frankfurt, Germany. The server hosts the database and local backups. Every 30 minutes, database backups are also copied to a private Cloudflare R2 bucket, where they are kept for 14 days. Requests to the Dozor sites pass through Cloudflare, see the section on third-party services.',
          ),
        ],
      },
      {
        id: 'secrets',
        title: text('Пароли и доступы к вашим системам', 'Passwords and access to your systems'),
        body: [
          p(
            'Пароли, логины, токены и сертификаты, которые вы сохраняете для проверок, шифруются AES-256-GCM до записи в базу. После сохранения их значения не показываются ни в интерфейсе, ни в API и не попадают в журналы. Ключ шифрования хранится в настройках сервера, а не в базе.',
            'Passwords, logins, tokens and certificates you save for checks are encrypted with AES-256-GCM before they are written to the database. Once saved, their values are never shown in the interface or the API and never written to logs. The encryption key is kept in the server configuration, not in the database.',
          ),
          p(
            'Токены сеансов и доступа к API хранятся только в виде хешей.',
            'Session and API access tokens are stored only as hashes.',
          ),
          p(
            'Агенту в вашей сети сервер передаёт только настройки его собственных проверок. Значения секретов сервер агенту не отправляет.',
            'The server sends an agent in your network only the settings of its own checks. It does not send secret values to the agent.',
          ),
        ],
      },
      {
        id: 'access',
        title: text('Кто видит данные', 'Who can see the data'),
        body: [
          p(
            'Данные компании видят только её участники, каждый в пределах своей роли. Разделение компаний проверяет сама база данных.',
            'Company data is visible only to its members, each within their role. The database itself enforces the separation between companies.',
          ),
          p(
            'Публичная статус-страница видна всем, у кого есть ссылка. На ней только то, что компания решила показать.',
            'A public status page is visible to anyone with the link. It shows only what the company chose to publish.',
          ),
          p(
            'Панель оператора облака показывает только сводные числа: сколько компаний, участников, проверок, инцидентов и отправленных уведомлений. О компании в ней видны название, короткий адрес, регион и дата создания. Проверок, людей, адресов, сообщений и содержимого уведомлений в панели нет. Каждый запрос оператора, который возвращает данные, записывается в журнал оператора. Приложение не может изменить или удалить этот журнал, он хранится без срока, в том числе после удаления компании.',
            'The cloud operator panel shows aggregate numbers only: how many companies, members, checks, incidents and sent notifications there are. For a company it shows the name, short address, region and creation date. It shows no checks, people, addresses, messages or notification contents. Every operator request that returns data is written to the operator log. The application cannot change or delete this log, and it is kept with no time limit, also after a company is deleted.',
          ),
          p(
            'У администратора сервера есть технический доступ к базе данных и резервным копиям. Такой доступ в журнал оператора не записывается.',
            'The server administrator has technical access to the database and its backups. Such access is not recorded in the operator log.',
          ),
        ],
      },
      {
        id: 'retention',
        title: text('Сроки хранения', 'Retention'),
        body: [
          {
            kind: 'dl',
            rows: [
              row(
                'Результаты проверок и поминутные агрегаты',
                'Check results and per-minute aggregates',
                '30 дней. После этого остаются только вердикты последних 60 раундов каждой проверки в каждом окружении, пока существует проверка',
                '30 days. After that, only the verdicts of the last 60 rounds of each check in each environment are retained for as long as the check exists',
              ),
              row('Почасовые и суточные агрегаты для графиков и доступности', 'Hourly and daily aggregates for charts and availability', '400 дней', '400 days'),
              row(
                'Сигналы heartbeat',
                'Heartbeat signals',
                '30 дней; последние сигналы каждой проверки хранятся, пока существует проверка',
                '30 days; the latest signals of each check are kept while the check exists',
              ),
              row(
                'Журнал действий компании',
                'Company activity log',
                '365 дней; последняя запись о скрытой подсказке зависимости от агента хранится дольше',
                '365 days; the latest entry about a dismissed agent dependency suggestion is kept longer',
              ),
              row(
                'Завершённые сеансы, коды входа, ссылки для сброса пароля, приглашения и одноразовые ссылки действий',
                'Ended sessions, sign-in codes, password reset links, invitations and one-time action links',
                '90 дней после окончания',
                '90 days after they end',
              ),
              row('Адрес IP, с которого создана компания', 'IP address a company was created from', '90 дней', '90 days'),
              row('Значения секретов архивного окружения', 'Secret values of an archived environment', '31 день после архивации', '31 days after archiving'),
              row(
                'Инциденты, постмортемы, история отправленных уведомлений, журнал действий аккаунта',
                'Incidents, postmortems, history of sent notifications, account activity log',
                'без срока, пока существует компания или аккаунт',
                'no time limit while the company or account exists',
              ),
              row(
                'Резервные копии базы',
                'Database backups',
                'На сервере — раз в сутки, хранение около двух недель (до 16 дней при успешном ежедневном резервном копировании). Каждая копия в течение 30 минут попадает в закрытый бакет Cloudflare R2 и хранится там 14 дней',
                'Local backups are made daily and kept for about two weeks (up to 16 days if daily backups succeed). Each backup reaches a private Cloudflare R2 bucket within 30 minutes and is kept there for 14 days',
              ),
              row('Журнал оператора облака', 'Cloud operator log', 'без срока', 'no time limit'),
            ],
          },
        ],
      },
      {
        id: 'deletion',
        title: text('Удаление и выгрузка', 'Deletion and export'),
        body: [
          p(
            'Удалённые сервисы, проверки, секреты и каналы исчезают из компании сразу. Результаты удалённых проверок и записи о них в журнале действий удаляются по срокам хранения выше.',
            'Deleted services, checks, secrets and channels disappear from the company at once. Results of deleted checks and their entries in the activity log are removed on the retention schedule above.',
          ),
          p(
            'Удалить компанию или аккаунт в самом сервисе пока нельзя. Чтобы удалить их, напишите на {contact} с почты аккаунта. Удалённые данные остаются в резервных копиях, пока не истечёт срок их хранения.',
            'You cannot delete a company or an account in the service yet. To have them deleted, write to {contact} from the account email address. Deleted data remains in backups until they expire.',
          ),
          p(
            'Владелец компании может выгрузить в настройках компании архив с её конфигурацией и журналом действий: компания и её настройки, окружения, участники, приглашения, токены API без хешей, агенты, подтверждения доменов, сервисы с окружениями и зависимостями, проверки, только названия секретов и журнал действий. Размер выгрузки ограничен 64 МБ. Остальные данные в выгрузку не входят.',
            'The company owner can download an archive with its configuration and activity log in the company settings: the company and its settings, environments, members, invitations, API tokens without hashes, agents, domain verifications, services with their environments and dependencies, checks, secret names only, and the activity log. The export is limited to 64 MB. No other data is exported.',
          ),
        ],
      },
      {
        id: 'third-parties',
        title: text('Сторонние сервисы', 'Third-party services'),
        body: [
          p(
            'Cloudflare. Все адреса Dozor (dozor.run, app.dozor.run и другие) работают за обратным прокси Cloudflare. Он расшифровывает TLS, поэтому видит запросы и ответы, включая адрес IP посетителя, и может ставить свои технические cookie. Кроме того, резервные копии базы, включая персональные данные, хранятся в закрытом бакете Cloudflare R2 (см. «Сроки хранения»).',
            'Cloudflare. All Dozor hosts (dozor.run, app.dozor.run and others) sit behind the Cloudflare reverse proxy. It terminates TLS, so it sees requests and responses, including the visitor’s IP address, and may set its own technical cookies. Database backups, including personal data, are also stored in a private Cloudflare R2 bucket (see "Retention").',
          ),
          p(
            'Почта. Коды входа, приглашения и уведомления отправляются через почтовый сервис Brevo. Он получает адрес получателя и текст письма.',
            'Email. Sign-in codes, invitations and notifications are sent through the Brevo mail service. It receives the recipient address and the message text.',
          ),
          p(
            'Push-уведомления. Apple Push Notification service для iOS и Firebase Cloud Messaging от Google для Android получают токен устройства и текст уведомления.',
            'Push notifications. Apple Push Notification service for iOS and Firebase Cloud Messaging by Google for Android receive the device token and the notification text.',
          ),
          p(
            'Telegram. Если вы подключили Telegram, уведомления отправляются через Telegram Bot API.',
            'Telegram. If you connected Telegram, notifications are sent through the Telegram Bot API.',
          ),
          p(
            'Вход через GitHub или Google. Если вы выбрали такой вход, провайдер передаёт нам вашу почту и идентификатор аккаунта.',
            'Sign-in with GitHub or Google. If you choose it, the provider sends us your email address and account identifier.',
          ),
          p(
            'ИИ-сводка. В облаке dozor.run сводка инцидента и черновик постмортема с помощью ИИ сейчас выключены. Перед включением здесь будет назван провайдер модели. Когда ИИ работает, модель получает данные только одного инцидента. Имена и идентификаторы людей мы в эти данные не добавляем, а в свободном тексте (заметки, сообщения статуса, ошибки) скрываются адреса почты, телефоны, адреса IP и ключи. Администратор компании может выключить ИИ в настройках компании.',
            'AI summary. In the dozor.run cloud, the AI incident summary and postmortem draft are currently off. Before they are switched on, the model provider will be named here. When AI is on, the model receives the data of one incident only. We do not add names or identifiers of people to that data, and in free text (notes, status messages, errors) email addresses, phone numbers, IP addresses and keys are masked. A company admin can switch AI off in the company settings.',
          ),
          p(
            'DNS. Имена хостов облачных проверок и вебхуков разрешаются через публичные DNS-серверы. Если на сервере не указаны другие, это 1.1.1.1 и 1.0.0.1 (Cloudflare).',
            'DNS. Host names of cloud checks and webhooks are resolved through public DNS servers. Unless the server names others, these are 1.1.1.1 and 1.0.0.1 (Cloudflare).',
          ),
          p(
            'Проверки, вебхуки и импорт обращаются только к адресам, которые указали вы.',
            'Checks, webhooks and imports contact only the addresses you specify.',
          ),
        ],
      },
      {
        id: 'cookies',
        title: text('Cookie и хранилище браузера', 'Cookies and browser storage'),
        body: [
          p(
            'Панель ставит один cookie сеанса (HttpOnly, Secure, SameSite=Lax) и временный cookie на время входа через GitHub или Google. В браузере она запоминает тему, язык, выбранную компанию и настройки интерфейса. В хранилище вкладки (sessionStorage) панель временно сохраняет адрес почты при регистрации и входе по коду, а при входе через GitHub или Google — отметку о начале входа через OAuth.',
            'The dashboard sets one session cookie (HttpOnly, Secure, SameSite=Lax) and a temporary cookie while you sign in with GitHub or Google. In the browser it remembers the theme, language, selected company and interface preferences. In the tab’s sessionStorage, the dashboard temporarily stores your email address during sign-up and code-based sign-in, and an OAuth sign-in marker when you sign in with GitHub or Google.',
          ),
          p(
            'Код этого сайта cookie не ставит и запоминает только выбранную тему. Код Dozor не содержит рекламы, счётчиков посещений и сторонних трекеров. Cloudflare, через который проходят запросы, может ставить свои технические cookie.',
            'The code of this site sets no cookies and remembers only the selected theme. Dozor’s code contains no ads, visitor counters or third-party trackers. Cloudflare, which requests pass through, may set its own technical cookies.',
          ),
        ],
      },
      {
        id: 'logs',
        title: text('Журналы сервера', 'Server logs'),
        body: [
          p(
            'Журнал доступа на прокси сервера Dozor выключен, журналы Cloudflare ведутся по его правилам. Журналы приложения не содержат адресов запросов, их тел, заголовков и адресов IP клиентов, а значения, похожие на пароли и ключи, из них вычищаются. Журнал каждой службы ограничен 50 МБ, старые записи перезаписываются.',
            'The access log of the Dozor server proxy is off; Cloudflare keeps its logs under its own rules. Application logs contain no request URLs, bodies, headers or client IP addresses, and values that look like passwords or keys are scrubbed. Each service keeps at most 50 MB of logs, and older entries are overwritten.',
          ),
        ],
      },
      {
        id: 'self-hosted',
        title: text('Если Dozor установлен у вас', 'If you run Dozor yourself'),
        body: [
          p(
            'Dozor можно установить на свой сервер. Тогда данные хранятся только там, и за них отвечает тот, кто установил и обслуживает эту установку. Установка не отправляет автору Dozor никаких данных.',
            'You can install Dozor on your own server. Then the data stays only there, and whoever installed and operates that installation is responsible for it. The installation sends no data to the author of Dozor.',
          ),
          p(
            'Почту, push-уведомления, Telegram, ИИ и DNS-серверы подключает администратор установки. Провайдер ИИ зависит от региона компании: YandexGPT (Yandex Cloud) для ru, Claude (Anthropic) для eu. Для Claude администратор может задать другой адрес API через ANTHROPIC_BASE_URL. Без ключей провайдера ИИ выключен. Эта политика описывает только облако dozor.run.',
            'Email, push notifications, Telegram, AI and DNS servers are configured by the administrator of the installation. The AI provider depends on the company’s region: YandexGPT (Yandex Cloud) for ru, Claude (Anthropic) for eu. For Claude, the administrator can specify a different API endpoint using ANTHROPIC_BASE_URL. Without provider keys, AI is off. This policy covers only the dozor.run cloud.',
          ),
        ],
      },
      {
        id: 'contact',
        title: text('Контакты', 'Contact'),
        body: [
          p(
            'Вопросы о данных, запросы на выгрузку, исправление или удаление: {contact}. Правила пользования сервисом описаны в {terms}.',
            'Questions about data and requests to export, correct or delete it: {contact}. The rules for using the service are in the {terms}.',
          ),
        ],
      },
    ],
  },
  terms: {
    title: text('Условия использования', 'Terms of Use'),
    description: text(
      'Условия использования облака Dozor на dozor.run: бесплатно, без гарантии доступности, проверять только свои системы.',
      'Terms of use of the Dozor cloud at dozor.run: free, no availability guarantee, check only your own systems.',
    ),
    intro: text(
      'Эти условия относятся к облаку Dozor на dozor.run. Это черновик: окончательный текст появится после проверки юристом.',
      'These terms apply to the Dozor cloud at dozor.run. It is a draft: the final text will follow a legal review.',
    ),
    sections: [
      {
        id: 'service',
        title: text('Сервис', 'The service'),
        body: [
          p(
            'Dozor на dozor.run — бесплатный сервис мониторинга и дежурств. Платных функций нет. Регистрируясь, вы принимаете эти условия.',
            'Dozor at dozor.run is a free monitoring and on-call service. There are no paid features. By signing up, you accept these terms.',
          ),
        ],
      },
      {
        id: 'availability',
        title: text('Без гарантии доступности', 'No availability guarantee'),
        body: [
          p(
            'Сервис предоставляется как есть. Мы не гарантируем, что он будет работать без перерывов, что каждая проверка выполнится и каждое уведомление дойдёт. Возможности сервиса могут меняться.',
            'The service is provided as is. We do not guarantee that it will run without interruptions, that every check will run or that every notification will arrive. Features may change.',
          ),
          p(
            'Сторожа тоже нужно сторожить: держите хотя бы одну независимую проверку на сам Dozor.',
            'A watchman needs watching too: keep at least one independent check on Dozor itself.',
          ),
        ],
      },
      {
        id: 'own-systems',
        title: text('Проверяйте только свои системы', 'Check only your own systems'),
        body: [
          p(
            'Добавляйте проверки только для систем, которыми вы владеете или на проверку которых у вас есть разрешение владельца.',
            'Add checks only for systems you own or have the owner’s permission to check.',
          ),
          p(
            'Пока владение доменом не подтверждено, проверки его адресов из облака выполняются не чаще раза в 5 минут, и таких проверок в компании может быть не больше 20.',
            'Until domain ownership is confirmed, cloud checks of its addresses run no more often than once every 5 minutes, and a company can have at most 20 such checks.',
          ),
        ],
      },
      {
        id: 'abuse',
        title: text('Злоупотребления', 'Abuse'),
        body: [
          p(
            'Нельзя использовать сервис для атак, сканирования чужих сетей, создания лишней нагрузки на чужие системы, рассылки спама и обхода ограничений.',
            'You may not use the service to attack or scan other people’s networks, put excess load on others’ systems, send spam or get around the limits.',
          ),
          p(
            'Подозрительные регистрации отмечаются в панели оператора. За злоупотребления мы вправе ограничить или закрыть доступ компании.',
            'Suspicious sign-ups are flagged in the operator panel. For abuse, we may restrict or close a company’s access.',
          ),
        ],
      },
      {
        id: 'your-data',
        title: text('Ваш аккаунт и данные', 'Your account and data'),
        body: [
          p(
            'Вы отвечаете за то, кого приглашаете в компанию, и за данные, которые добавляете. Храните пароли и токены доступа в секрете.',
            'You are responsible for whom you invite to your company and for the data you add. Keep your passwords and access tokens secret.',
          ),
          p(
            'Как мы обращаемся с данными, описано в {privacy}.',
            'How we handle data is described in the {privacy}.',
          ),
        ],
      },
      {
        id: 'license',
        title: text('Исходный код', 'Source code'),
        body: [
          p(
            'Код Dozor открыт под лицензией MIT. Вы можете установить Dozor на свой сервер. К такой установке эти условия не относятся, для неё действует лицензия MIT.',
            'The Dozor source code is open under the MIT license. You can install Dozor on your own server. These terms do not apply to such an installation; the MIT license does.',
          ),
        ],
      },
      {
        id: 'liability',
        title: text('Ответственность', 'Liability'),
        body: [
          p(
            'В пределах, допустимых законом, мы не отвечаем за убытки из-за перерывов в работе сервиса, невыполненных проверок и недоставленных уведомлений.',
            'To the extent permitted by law, we are not liable for losses caused by service interruptions, missed checks or undelivered notifications.',
          ),
        ],
      },
      {
        id: 'changes',
        title: text('Изменения условий', 'Changes to these terms'),
        body: [
          p(
            'Новая редакция условий публикуется на этой странице с датой, с которой она действует.',
            'A new version of these terms is published on this page with the date it takes effect.',
          ),
        ],
      },
      {
        id: 'contact',
        title: text('Контакты', 'Contact'),
        body: [p('Вопросы об условиях и сообщения о злоупотреблениях: {contact}.', 'Questions about these terms and abuse reports: {contact}.')],
      },
    ],
  },
};

/** Site path of a legal page without the locale prefix. */
export const legalPath = (doc: LegalDoc): string => `/${doc}/`;

/** A paragraph split into text and the tokens it links ({contact}, {privacy}, {terms}). */
export type LegalPart = { readonly kind: 'text'; readonly value: string } | { readonly kind: 'contact' } | { readonly kind: 'doc'; readonly doc: LegalDoc };

export function legalParts(paragraph: string): LegalPart[] {
  return paragraph
    .split(/(\{contact\}|\{privacy\}|\{terms\})/)
    .filter((part) => part !== '')
    .map((part): LegalPart => {
      if (part === '{contact}') return { kind: 'contact' };
      if (part === '{privacy}') return { kind: 'doc', doc: 'privacy' };
      if (part === '{terms}') return { kind: 'doc', doc: 'terms' };
      return { kind: 'text', value: part };
    });
}
