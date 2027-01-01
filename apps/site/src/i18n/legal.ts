// Privacy policy and terms of the dozor.run cloud (T-511, DZ-06). Published as a draft (owner, docs/DECISIONS.md 2027-01-01) from screen W3
// of the handoff; every statement describes what the code does today, see the T-511 report for the file and line behind each one. Change
// the code first, then this text. Tokens in a paragraph: {contact} becomes the mail link, {privacy} and {terms} the link to that page.
import { text, type Localized } from './guides';

export const legalDocs = ['privacy', 'terms'] as const;
export type LegalDoc = (typeof legalDocs)[number];

export const LEGAL_CONTACT = 'contact@dozor.run';
/** The date the current text took effect, ISO (for the time element) and as printed. */
export const LEGAL_EFFECTIVE = '2027-01-01';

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
  draft: text('Черновик, действует с 1 января 2027', 'Draft, effective 1 January 2027'),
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
            'Аккаунт: почта, имя, язык и часовой пояс. Пароль хранится только в виде хеша argon2id. При входе через GitHub или Google мы храним идентификатор аккаунта у этого провайдера.',
            'Account: email address, name, language and time zone. The password is stored only as an argon2id hash. If you sign in with GitHub or Google, we store your account identifier at that provider.',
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
            'Облако dozor.run работает на сервере во Франкфурте (Германия). Там же хранятся база данных и её резервные копии.',
            'The dozor.run cloud runs on a server in Frankfurt, Germany. The database and its backups are kept there as well.',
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
            'Панель оператора облака показывает только сводные числа: сколько компаний, участников, проверок, инцидентов и отправленных уведомлений. О компании в ней видны название, короткий адрес, регион и дата создания. Проверок, людей, адресов, сообщений и содержимого уведомлений в панели нет. Каждое обращение к панели, включая просмотр, записывается в журнал оператора, который нельзя изменить или удалить.',
            'The cloud operator panel shows aggregate numbers only: how many companies, members, checks, incidents and sent notifications there are. For a company it shows the name, short address, region and creation date. It shows no checks, people, addresses, messages or notification contents. Every request to the panel, viewing included, is written to the operator log, which cannot be changed or deleted.',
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
              row('Результаты проверок и поминутные агрегаты', 'Check results and per-minute aggregates', '30 дней', '30 days'),
              row('Почасовые и суточные агрегаты для графиков и доступности', 'Hourly and daily aggregates for charts and availability', '400 дней', '400 days'),
              row('Сигналы heartbeat', 'Heartbeat signals', '30 дней', '30 days'),
              row('Журнал действий компании', 'Company activity log', '365 дней', '365 days'),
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
              row('Резервные копии базы', 'Database backups', 'раз в сутки, каждая хранится 14 дней', 'daily, each kept for 14 days'),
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
            'Владелец компании может выгрузить все её данные одним архивом в настройках компании. Зашифрованные значения секретов и хеши токенов в выгрузку не входят.',
            'The company owner can export all its data as one archive in the company settings. Encrypted secret values and token hashes are not included.',
          ),
        ],
      },
      {
        id: 'third-parties',
        title: text('Сторонние сервисы', 'Third-party services'),
        body: [
          p(
            'Почта. Коды входа, приглашения и уведомления отправляются через почтовый сервер (SMTP), подключённый к облаку. Он получает адрес получателя и текст письма.',
            'Email. Sign-in codes, invitations and notifications are sent through the mail server (SMTP) connected to the cloud. It receives the recipient address and the message text.',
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
            'ИИ-сводка. Сводку инцидента и черновик постмортема пишет внешняя языковая модель, если её провайдер подключён на сервере: YandexGPT (Yandex Cloud) или Claude (Anthropic), в зависимости от региона установки. Модель получает данные только одного инцидента. Имена и идентификаторы людей в них не передаются, а адреса почты, телефоны, адреса IP и ключи в тексте скрываются. Администратор компании может выключить ИИ в настройках компании. По умолчанию ИИ включён.',
            'AI summary. An incident summary and a postmortem draft are written by an external language model when its provider is connected on the server: YandexGPT (Yandex Cloud) or Claude (Anthropic), depending on the installation region. The model receives the data of one incident only. Names and identifiers of people are not included, and email addresses, phone numbers, IP addresses and keys in the text are masked. A company admin can switch AI off in the company settings. AI is on by default.',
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
            'Панель ставит один cookie сеанса (HttpOnly, Secure, SameSite=Lax) и временный cookie на время входа через GitHub или Google. В браузере она запоминает тему, язык, выбранную компанию и настройки интерфейса.',
            'The dashboard sets one session cookie (HttpOnly, Secure, SameSite=Lax) and a temporary cookie while you sign in with GitHub or Google. In the browser it remembers the theme, language, selected company and interface preferences.',
          ),
          p(
            'Этот сайт cookie не ставит и запоминает только выбранную тему. В сервисе нет рекламы, счётчиков посещений и сторонних трекеров.',
            'This site sets no cookies and remembers only the selected theme. The service has no ads, visitor counters or third-party trackers.',
          ),
        ],
      },
      {
        id: 'logs',
        title: text('Журналы сервера', 'Server logs'),
        body: [
          p(
            'Журнал доступа на прокси выключен. Журналы приложения не содержат адресов запросов, их тел, заголовков и адресов IP клиентов, а значения, похожие на пароли и ключи, из них вычищаются. Журнал каждой службы ограничен 50 МБ, старые записи перезаписываются.',
            'The proxy access log is off. Application logs contain no request URLs, bodies, headers or client IP addresses, and values that look like passwords or keys are scrubbed. Each service keeps at most 50 MB of logs, and older entries are overwritten.',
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
            'Почту, push-уведомления, Telegram, ИИ и DNS-серверы подключает администратор установки. Эта политика описывает только облако dozor.run.',
            'Email, push notifications, Telegram, AI and DNS servers are configured by the administrator of the installation. This policy covers only the dozor.run cloud.',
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
