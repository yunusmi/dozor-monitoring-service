# Dozor на собственном сервере

Установка из подготовленного архива с проверкой SHA-256 описана в [руководстве установщика](../install/README.md).

Инструкция для владельца: как поставить Dozor на один сервер, обновлять, делать резервные копии, восстанавливать и откатывать.
Все команды выполняете вы на сервере; агенты разработки ничего не разворачивают.

Облачный Дозор работает в одном регионе. Готовые образы рассчитаны на `DOZOR_REGIONS=ru` (значение по умолчанию).
Для своего сервера можно собрать образы с `eu`, `ru,eu` или `eu,ru` по [инструкции для регионов](regions/README.md).
Укажите значение в `environment` до запуска `./dozor.sh build` и скопируйте в `DOZOR_VERSION` весь выведенный тег
вместе с суффиксом `-eu`, `-ru-eu` или `-eu-ru`. При смене списка пересоберите образы. Список сам по себе
не создаёт второй сервер или независимый контур.

Состав (`compose.yml`, проект `dozor`):

| Служба | Что делает | Наружу |
|---|---|---|
| `postgres` | PostgreSQL 16.6 + TimescaleDB 2.17.2, роли `dozor_owner`, `dozor_app`, `dozor_system`, `dozor_operator` (API панели оператора), `dozor_stats` (без входа) | нет |
| `redis` | Redis 7.4.12 (пароль, TLS, `noeviction`) | нет |
| `rabbitmq` | RabbitMQ 4.1.8 (TLS, пользователи `dozor_api`, `dozor_worker`) | нет |
| `certs`, `rabbitmq-init`, `migrate` | разовые задачи при каждом `up`: сертификаты, пользователи RabbitMQ, миграции | нет |
| `api` | REST, WebSocket, шлюз агентов | нет (через `web`) |
| `worker` | планировщик, облачные проверки, инциденты, эскалации, оповещения | нет |
| `web` | панель (статические файлы) и прокси `/api/`, `/public/`, `/ws`, `/agent` к API | `127.0.0.1:8080` |
| `status` | публичные страницы статуса | нет: только через прокси-контейнер в сети front (Caddy) |
| `backup` | `pg_dump` по расписанию в `infra/prod/backups` | нет |
| `admin`, `site`, `proxy` | панель оператора, лендинг, Caddy с TLS — профили, по умолчанию выключены | — |

Порядок запуска: сертификаты → базы → пользователи RabbitMQ и миграции → API → worker; web и status после API
(порядок миграция → API → worker из `docs/STATUS.md`). Внутри сети compose все соединения с базами идут по TLS с собственным
удостоверяющим центром (задача `certs`); пароли и ключи берутся только из файла `environment`.

Сети: `front` (web, status, admin, site, proxy и api) и `backend` — внутренняя, без выхода наружу (postgres, redis, rabbitmq,
rabbitmq-init, api, worker; migrate и backup работают в сетевом пространстве postgres). Worker выходит в интернет через отдельную
сеть `egress`, где никто не слушает. Контейнер, принимающий запросы из интернета, до баз не достаёт.

Все сторонние образы закреплены по digest (`compose.yml`, `Dockerfile`). TimescaleDB 2.17.2 — последний выпуск линии 2.17
(образ на PostgreSQL 16.6): новые исправления PostgreSQL 16 приходят только с более новой минорной версией TimescaleDB. Переход на
неё — ваше решение: та же версия нужна стенду разработки, миграциям и восстановлению копий (раздел 6).

## 1. Требования к серверу

- Linux x86_64 или arm64, Docker Engine 26+ с плагином Compose 2.30+ (нужны `volume.subpath` и `--wait`), `git`, `curl`, `openssl`.
- Небольшая установка (до ~10 компаний, до ~500 проверок с интервалом 1 мин): **4 vCPU, 8 ГБ RAM, 80 ГБ SSD**.
  Минимум для пробного запуска: 2 vCPU, 4 ГБ RAM, 40 ГБ SSD.
  Оценка памяти: PostgreSQL 1–2 ГБ, RabbitMQ ~0,5 ГБ, Redis до 256 МБ (`DOZOR_REDIS_MAXMEMORY`), API и worker по 0,3–0,6 ГБ,
  web и status по ~0,1 ГБ. Диск: сырые результаты проверок хранятся 30 дней (около 1 КБ на результат: 500 проверок × 1440 в сутки
  ≈ 0,7 ГБ в сутки до сжатия TimescaleDB), плюс копии в `backups` (по умолчанию 14 штук) и образы (~3 ГБ).
- Образы Dozor — одним из двух путей: **готовые из CI** (GitHub Actions собирает их и публикует в GitHub Container Registry,
  сервер только скачивает, раздел 4, «Образы из CI») или **сборка на самом сервере** (`./dozor.sh build`), которой нужен доступ к
  Docker Hub и реестру npm и 4+ ГБ RAM. Серверу меньше этого (например, 1 vCPU и 4 ГБ RAM) подходят только образы из CI.
  Node.js на сервере не нужен: он внутри образов. Проект переходит на **Node 26** (ваше решение от 2026-12-21, T-366): образы
  собираются на официальном `node:26.15.1-bookworm-slim`, закреплённом по digest в `Dockerfile`.
- Открытые порты: 80 и 443 (ваш reverse proxy или профиль `proxy`). Остальное наружу не публикуется.
- **Порты, опубликованные Docker, обходят ufw/firewalld** (правила Docker стоят раньше). Панель admin привязана только к 127.0.0.1. Web и site
  публикуются только на `DOZOR_BIND` (по умолчанию `127.0.0.1`), и `DOZOR_BIND` никогда не бывает `0.0.0.0` или публичным адресом.
- Рекомендуется `"userland-proxy": false` в `/etc/docker/daemon.json` (затем `systemctl restart docker`): тогда контейнер всегда
  видит настоящий адрес собеседника, а не адрес шлюза Docker, которому API доверяет `X-Forwarded-For` (раздел 2).
- Исходящие соединения worker: проверяемые сервисы клиентов, DNS-резолверы проверок (`CLOUD_PROBE_RESOLVERS`, по умолчанию
  1.1.1.1 и 1.0.0.1, UDP/TCP 53), SMTP, вебхуки, Telegram, APNs/FCM.

## 2. DNS и TLS

Для размещённого Дозора используются следующие записи. Публикуйте AAAA только при рабочем IPv6.
Для дополнительных сервисов сначала настройте маршрут и сертификат на прокси.

| Имя | Запись | Назначение |
|---|---|---|
| `app.dozor.run` | A/AAAA | Панель и единый хост API (`/api`, `/public`), WebSocket (`/ws`) и агентов (`/agent`) |
| `status.dozor.run` | A/AAAA | Страницы статуса и цель CNAME для доменов клиентов |
| `dozor.run`, `www.dozor.run` | A/AAAA корня, CNAME www на корень | Лендинг и перенаправление с www |
| `docs.dozor.run`, `get.dozor.run`, `demo.dozor.run` | A/AAAA или CNAME на соответствующий фронтенд | Документация, установщик и демопанель |
| `dozor.run` | TXT SPF | Разрешённые отправители писем от `no-reply@dozor.run` по данным почтового провайдера |
| `<селектор>._domainkey.dozor.run` | TXT или CNAME DKIM | Селектор и значение предоставляет почтовый провайдер |
| `_dmarc.dozor.run` | TXT DMARC | Политика проверки домена отправителя |

Для собственной установки достаточно двух имён, оба указывают на сервер (записи A/AAAA):

- панель, например `app.example.ru` → `web` (`127.0.0.1:8080`);
- страницы статуса, например `status.example.ru` → `status` (порт на сервере **не публикуется**, см. ниже).

**Страницы статуса доступны только через прокси-контейнер в сети front с фиксированным адресом.** Приложение статуса читает
`X-Forwarded-For` (адрес посетителя, по нему API считает лимит запросов, T-408) только от точного адреса из
`STATUS_TRUSTED_PROXIES`. Опубликованный порт Docker пропускал бы клиентов напрямую, и через userland-proxy они выглядели бы как
шлюз Docker; поэтому порта нет, а доверенный адрес — один контейнер, по умолчанию Caddy (`<DOZOR_FRONT_PREFIX>.20`, профиль `proxy`).

TLS снаружи делает reverse proxy. Варианты (выбор за вами):

1. **Профиль `proxy` (Caddy) для обоих имён** — единственный вариант, при котором страницы статуса работают без доработок.
   Caddy сам получает сертификаты Let's Encrypt. Заполните `DOZOR_APP_DOMAIN`, `DOZOR_STATUS_DOMAIN`, `DOZOR_ACME_EMAIL`, впишите
   `proxy` в `COMPOSE_PROFILES` (например `COMPOSE_PROFILES=proxy`) и выполните `./dozor.sh up`. Порты 80 и 443 должны быть
   свободны. Журнал запросов Caddy выключен; `X-Forwarded-For` он выставляет сам: присланный клиентом заголовок отбрасывает и
   пишет адрес собеседника без порта. Адрес Caddy уже в `TRUSTED_PROXIES` (API) и в `STATUS_TRUSTED_PROXIES` по умолчанию.
2. **Ваш прокси на сервере** (nginx, Caddy, Traefik вне compose) — для панели:
   - проксировать `app.example.ru` целиком на `http://127.0.0.1:8080`, включая WebSocket (`/ws` для панели, `/agent` для агентов):
     в nginx `proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`,
     `proxy_read_timeout 3600s` для `/ws` и `/agent`;
   - передавать `X-Forwarded-For`, **дописывая адрес клиента без порта** (`proxy_set_header X-Forwarded-For
     $proxy_add_x_forwarded_for` в nginx делает именно так);
   - **не писать в журнал адреса запросов** `/api/v1/heartbeat/*` (в них токен) — проще всего выключить access log или убрать из
     формата `$request_uri`;
   - прокси на этом же сервере приходит к `web` с адреса шлюза сети front (`<DOZOR_FRONT_PREFIX>.1`), который уже есть в
     `TRUSTED_PROXIES` по умолчанию; ничего настраивать не нужно.

   Для `status.example.ru` такой прокси до приложения статуса не достаёт. Либо запустите ваш прокси **контейнером в сети front**
   с фиксированным адресом ниже .128 (например `<DOZOR_FRONT_PREFIX>.21`, сеть `dozor_front`), впишите этот адрес в
   `STATUS_TRUSTED_PROXIES` и добавьте его к `TRUSTED_PROXIES`; он проксирует `status.example.ru` на `http://status:4321` с
   **неизменённым заголовком Host** (`proxy_set_header Host $host`) и дописывает адрес клиента в `X-Forwarded-For` без порта.
   Либо используйте вариант 1 для обоих имён.

   Ваш прокси должен ставить `Strict-Transport-Security: max-age=31536000` (без includeSubDomains) либо передавать
   `X-Forwarded-Proto: https`; приложение статуса верит ему только от адреса из `STATUS_TRUSTED_PROXIES`.
3. **Прокси на другой машине** (балансировщик хостинга, отдельный nginx) — тоже только для панели, три настройки вместе:
   - `DOZOR_BIND` — адрес **частного** интерфейса этого сервера, который видит прокси (например `10.0.0.5`); не `0.0.0.0` и не
     публичный адрес: Docker публикует порт в обход ufw, и `X-Forwarded-For` смог бы прислать кто угодно;
   - `TRUSTED_PROXIES` — весь список по умолчанию и адрес прокси, например
     `172.29.73.1,172.29.73.10,172.29.73.11,172.29.73.12,172.29.73.20,10.0.0.7`: значение **заменяет** список по умолчанию, а
     без адресов web, status и admin API перестанет видеть адреса клиентов;
   - `"userland-proxy": false` в `/etc/docker/daemon.json` (раздел 1), чтобы `web` видел адрес прокси, а не шлюза Docker.
   Проверка: в журнале `./dozor.sh logs api` у запросов адрес клиента, а не прокси. Страницы статуса в этой схеме требуют
   прокси-контейнера на этом сервере (вариант 1 или контейнер из варианта 2).

   Ваш прокси должен ставить `Strict-Transport-Security: max-age=31536000` (без includeSubDomains) либо передавать
   `X-Forwarded-Proto: https`; приложение статуса верит ему только от адреса из `STATUS_TRUSTED_PROXIES`.

4. **Общий сервер с `infra-nginx` (репозиторий server-infra)** — TLS и порты 80/443 у общего nginx, Caddy Dozor становится мостом к
   нему, у всех служб лимиты памяти: раздел «Общий сервер (server-infra)» ниже. Так работает production Dozor.

Профили `admin`, `site` и `proxy` включаются только через `COMPOSE_PROFILES` в `environment`: тогда `./dozor.sh up` их и
запускает, и обновляет вместе с остальными службами.

Собственные домены клиентов для страниц статуса (CNAME, Q-67) пока не поддерживаются: сертификаты для них не выпускаются.

## 3. Первая установка

```sh
# 1. код
sudo mkdir -p /opt/dozor && sudo chown "$USER" /opt/dozor
git clone <адрес репозитория> /opt/dozor && cd /opt/dozor/infra/prod

# 2. файл окружения: каждая переменная описана в нём самом
cp environment.example environment && chmod 600 environment
openssl rand -hex 32          # по одному значению на каждый DOZOR_*_PASSWORD (8 штук)
openssl rand -base64 32       # ключ для ENCRYPTION_KEY=k1:active:<ключ>
```

Заполните в `environment` как минимум: все `DOZOR_*_PASSWORD`, `ENCRYPTION_KEY`, `CLOUD_PROBE_DENY_CIDRS` (публичный IP сервера,
например `203.0.113.10/32`), `PUBLIC_URL`, `STATUS_PUBLIC_URL`, `SMTP_URL`, `MAIL_FROM`, `WORKER_LOCATIONS`
(например `fra`), `WORKER_NOTIFIER=on`, `NOTIFIER_EMAIL`, `NOTIFIER_WEBHOOK`, `NOTIFIER_TELEGRAM` и при `NOTIFIER_EMAIL=on` блок `SMTP_*`.

**Сохраните копию `environment` вне сервера** (менеджер паролей): без `ENCRYPTION_KEY` зашифрованные секреты компаний не
восстановить даже из резервной копии базы.

```sh
# 3. каталог резервных копий: владелец 70:70 (пользователь postgres в контейнере backup), права 0700 — копии содержат все данные
mkdir -p backups && sudo chown 70:70 backups && sudo chmod 700 backups
# (другой каталог в DOZOR_BACKUP_DIR — с теми же владельцем и правами)

# 4. образы — ОДИН из двух путей
chmod +x dozor.sh
# а) из CI (раздел 4, «Образы из CI»): вход в реестр, DOZOR_IMAGE_PREFIX и DOZOR_VERSION в environment, затем
./dozor.sh pull
# б) сборка здесь (10–20 минут, 4+ ГБ RAM; DOZOR_IMAGE_PREFIX пустой); команда печатает тег —
#    впишите его в environment: DOZOR_VERSION=<тег>. Образы Dozor в этом режиме никогда не скачиваются (раздел 4)
./dozor.sh build

# 5. проверка файла и запуск
./dozor.sh check
./dozor.sh up          # ждёт, пока все службы станут healthy
./dozor.sh smoke       # статус проверяется изнутри сети; снаружи: ./dozor.sh smoke https://app.example.ru https://status.example.ru
```

Затем настройте reverse proxy (раздел 2) и откройте `https://app.example.ru`.

### Первая учётная запись

Отдельной команды для создания владельца нет: первая учётная запись создаётся обычной регистрацией.

1. Откройте `https://app.example.ru/signup`, введите почту и пароль.
2. На почту придёт код подтверждения: письмо отправляет API через `SMTP_URL`. **Без рабочего SMTP-аккаунта зарегистрироваться
   нельзя** — заведите почтовый ящик у почтового провайдера или используйте SMTP хостинга. Проверить отправку можно в журнале
   `./dozor.sh logs api`.
3. После подтверждения мастер онбординга предложит создать компанию; создатель становится её владельцем.

Регистрация открыта для всех, кто знает адрес. Если сервер не должен принимать чужих, закройте `/signup` на своём прокси после
создания нужных учётных записей (остальных приглашайте из панели).

## Общий сервер (server-infra)

Production Dozor работает на небольшом общем сервере (1 vCPU, на Dozor около 1,7 ГБ RAM) рядом с другими проектами. Порты 80/443 и
TLS там у общего контейнера `infra-nginx` (nginx 1.27) из репозитория server-infra: сертификат Cloudflare Origin для `dozor.run` и
`*.dozor.run`, real-IP Cloudflare, общие зоны `limit_req`. Конфиги сайтов живут в репозиториях проектов и монтируются в
`infra-nginx` по пути `/etc/nginx/sites/<проект>/`. Ниже `<IP сервера>` — его публичный адрес, `<каталог server-infra>` — рабочая
копия server-infra на сервере; оба значения в этот репозиторий не пишутся (он станет публичным, а прямой адрес обходит Cloudflare).

Для этого режима есть override `shared/compose.shared.yml`. `./dozor.sh` добавляет его (`-f`), когда в `environment` задано
`DOZOR_COMPOSE_OVERRIDE=shared/compose.shared.yml`; `./dozor.sh check` проверяет, что это файл внутри `infra/prod` и что он вместе с
`compose.yml` даёт рабочую конфигурацию. Файлы:

| Файл | Что делает |
|---|---|
| `shared/compose.shared.yml` | лимиты памяти всех служб, настройки PostgreSQL, RabbitMQ, Redis и Node.js под малую память, лёгкие healthcheck; `proxy` — мост к `infra-nginx` |
| `shared/Caddyfile` | Caddy без TLS: `app.`, `status.` и лендинг (`DOZOR_SITE_DOMAIN`, профиль `site`) по HTTP на порту 80, `X-Forwarded-For` только от `infra-nginx` (172.29.74.2/32) |
| `shared/rabbitmq-memory.conf` | абсолютный порог памяти RabbitMQ (192 МиБ при лимите 320 МиБ) |
| `shared/nginx/dozor.conf` | конфиг сайта для `infra-nginx`: `app.dozor.run`, `status.dozor.run` и лендинг `dozor.run` на 443 (TLS, HTTP/2), `www.dozor.run` — 301 на `dozor.run`, с 80 — редирект на HTTPS |

```
Cloudflare ─▶ infra-nginx :443 (TLS, сети infra-edge и infra-dozor)
                 └─▶ dozor-proxy:80 (Caddy; сети infra-dozor и dozor_front, адрес <DOZOR_FRONT_PREFIX>.20)
                        ├─▶ <P>.10:8080 web    ─▶ api:3000   (app.dozor.run: панель, /api/, /public/, /ws, /agent)
                        ├─▶ <P>.11:4321 status ─▶ api:3000   (status.dozor.run)
                        └─▶ <P>.13:8080 site                 (dozor.run, профиль site)
```

Лендинг включается двумя строками в `environment`: `COMPOSE_PROFILES=proxy,site` и `DOZOR_SITE_DOMAIN=dozor.run`. Без профиля Caddy
отвечает на `dozor.run` 502, без переменной — 421. С `site` постоянные службы занимают по лимитам 1776 МиБ (около 1,73 ГиБ).

Caddy обращается к `web` и `status` по их постоянным адресам в `dozor_front` (`<P>` = `DOZOR_FRONT_PREFIX`), а не по именам: он
подключён к двум сетям. Адреса в сети Dozor позволяют выбирать нужный контейнер независимо от порядка ответов DNS.


Что меняется относительно обычной установки:

- `proxy` (Caddy) включён всегда: в override профиль сброшен, поэтому `COMPOSE_PROFILES` на него не влияет (пишите
  `COMPOSE_PROFILES=proxy`, чтобы файл читался однозначно; `admin` и `site` добавляются туда же при необходимости). Имя контейнера
  `dozor-proxy`, он подключён к внешней сети `infra-dozor` и сохраняет постоянный адрес `.20` в `dozor_front`, поэтому
  `TRUSTED_PROXIES` и `STATUS_TRUSTED_PROXIES` по умолчанию остаются верными. Портов наружу у него нет, сертификатов он не получает.
- Порты на сервере публикуются только на `127.0.0.1`: `web` (`127.0.0.1:${DOZOR_WEB_PORT:-8080}`, для `./dozor.sh smoke`), а при
  профилях — `admin` и `site`. `DOZOR_BIND` в этом режиме не действует (оставьте пустым).
- Журналы: у `infra-nginx` для имён Dozor журнал запросов выключен, журнал ошибок — только уровня `crit` (nginx пишет строку запроса
  в каждое сообщение об ошибке, а в адресах Dozor токены: heartbeat, ссылки сброса пароля, приглашений и подписок). Caddy журнал
  запросов не ведёт, а из своих сообщений об ошибках вырезает адрес и заголовки запроса. Сбой Dozor виден в `./dozor.sh ps` и smoke.
- `/api/` и `/public/` ограничены общей зоной `api_general` (30 запросов/с с адреса, всплеск 120); ответ 429. Это **не** мягче
  лимита API во всём: API считает 1200 запросов в фиксированную минуту и пропускает их всплеском, а зона — только 120 сверх 30/с.
  Поэтому сигналы heartbeat (`/api/v1/heartbeat/…`) идут без этой зоны: много cron-задач за одним NAT шлют сигнал в :00 одной минуты,
  и 429 означал бы ложный инцидент «heartbeat пропущен». Их ограничивает сам API. Если Q-05 сменит путь на `/hb/{токен}`, location в
  `dozor.conf` меняется вместе с ним. Тело запроса — до 2 МБ на `app.dozor.run` (у API не больше 1 МиБ JSON), до 64 КБ на статусе.
- WebSocket (ровно `/ws` панели и ровно `/agent` агентов; страницы панели вроде `/agents` — обычные запросы): nginx держит
  соединение до часа без трафика.
- HSTS: ровно один заголовок `Strict-Transport-Security: max-age=31536000` (без includeSubDomains и preload) — его ставит
  `infra-nginx`, заменяя заголовок приложений. HSTS, включённый в зоне Cloudflare (SSL/TLS → Edge Certificates), добавит второй
  заголовок: для этих имён (`app.`, `status.`, `dozor.run`, `www.`) держите его выключенным и проверьте ответ (шаг 5).
- Healthcheck `api`, `web` и `status` в override — запрос через bash `/dev/tcp` вместо второго процесса Node.js (`node -e fetch`
  каждые 15 с занимал в том же лимите памяти ещё ~22 МиБ, bash — ~2 МиБ).

### Адрес посетителя

Каждый узел передаёт дальше **один** адрес и верит заголовку только от известного соседа:

1. **Cloudflare → infra-nginx.** `nginx.conf` server-infra берёт адрес из `CF-Connecting-IP` только у соединений из сетей
   Cloudflare (`snippets/cloudflare-real-ip.inc`); прямое соединение остаётся со своим адресом. Это `$remote_addr`.
2. **infra-nginx → dozor-proxy.** `dozor.conf` пишет `X-Forwarded-For: $remote_addr` — одно значение; всё, что прислали посетитель и
   Cloudflare, отбрасывается (поэтому общий `proxy-params.inc` с `$proxy_add_x_forwarded_for` здесь не подключается).
   `X-Forwarded-Proto: https`, `Host` без изменений.
3. **dozor-proxy (Caddy).** Верит `X-Forwarded-For` только от nginx на `172.29.74.2/32` в отдельной сети `infra-dozor`.
   Берёт правое значение за пределами доверенного адреса
   (`trusted_proxies_strict`); от любого другого соседа — адрес соединения. Дальше передаёт **одно** значение `X-Forwarded-For` и
   `X-Forwarded-Proto: https`, `Host` без изменений.
4. **web → API.** `web` дописывает адрес соседа (`.20`); API верит `X-Forwarded-For` от `.10` (web) и `.20` (`TRUSTED_PROXIES` по
   умолчанию) и видит адрес посетителя.
5. **status → API.** `status` читает `X-Forwarded-For` только от `.20` (`STATUS_TRUSTED_PROXIES` по умолчанию) и передаёт API адрес
   посетителя.

Запрос с самого сервера (`curl --resolve … 127.0.0.1`) приходит в `infra-nginx` с адреса шлюза `infra-edge`, и Dozor увидит адрес
`infra-nginx` — это ожидаемо.

**Обновление T-480.** До переключения прокси создайте сеть через [изменение server-infra](shared/README.md). Сначала обновляется nginx, затем прокси Dozor. Существующую сеть других приложений оставьте без изменений.

### Бюджет памяти

Лимиты задаёт `shared/compose.shared.yml` (там же расшифровка). Лимит ограничивает RAM; сверх него Docker разрешает столько же
swap. Контейнер, превысивший лимит, ядро убивает, Docker перезапускает: `docker inspect --format '{{.State.OOMKilled}}'
dozor-<служба>-1`. Лимиты меняйте в override вместе с флагами кучи Node.js.

| Служба | Лимит | Внутри |
|---|---|---|
| `postgres` | 448 МиБ | `shared_buffers` 128MB, `effective_cache_size` 256MB, `work_mem` 4MB, `maintenance_work_mem` 32MB, `max_connections` 100, 4 фоновых процесса TimescaleDB, без параллельных запросов и JIT |
| `rabbitmq` | 320 МиБ | порог `vm_memory_high_watermark.absolute` 192 МиБ (выше него публикация блокируется); в простое ~135 МБ |
| `redis` | 64 МиБ | `maxmemory` 32mb (`DOZOR_REDIS_MAXMEMORY`, не больше 48mb) и запас на перезапись AOF |
| `api` | 256 МиБ | `--max-old-space-size=160` |
| `worker` | 256 МиБ | `--max-old-space-size=144`, `WORKER_PREFETCH` 4 (тело ответа проверки — до 10 МиБ вне кучи) |
| `web` | 96 МиБ | `--max-old-space-size=32` (занято ~22 МиБ; `./dozor.sh smoke` запускает здесь ещё один Node.js, пик ~+23 МиБ) |
| `status` | 128 МиБ | `--max-old-space-size=64` (занято ~37 МиБ) |
| `backup` | 64 МиБ | `pg_dump` / `pg_restore` |
| `proxy` | 48 МиБ | Caddy |
| **итого** | **1680 МиБ** (~1,64 ГиБ) | постоянно работающие службы |
| разовые при каждом `up` | 64 / 160 / 320 МиБ | `certs`, `rabbitmq-init`, `migrate` (`--max-old-space-size=192`), см. ниже |
| профили | по 96 МиБ | `admin`, `site` |

Разовые службы при **первой** установке работают до старта api и worker. При **обновлении** `migrate` и `rabbitmq-init` работают,
пока старые api и worker ещё запущены: на эту минуту сумма лимитов около 2,1 ГиБ (1680 + 160 + 320 МиБ). Реально они берут заметно
меньше своих лимитов, но обновляйте в тихое время.

`max_connections=100` (меньше нельзя: `postgres/health.sh` требует не меньше 100) покрывает пулы (API 10 + 10, worker 10 + 10), миграции, копии, healthcheck и `rotate-key`; второй процесс
API или worker на этой базе потребует поднять его и лимит postgres.

**Через сутки после запуска (и после первого обновления) измерьте пики:** лимиты выбраны по замерам в простое, а не под нагрузкой.

```sh
for c in $(docker ps --format '{{.Names}}' --filter label=com.docker.compose.project=dozor); do
  echo "$c peak=$(( $(docker exec "$c" cat /sys/fs/cgroup/memory.peak) / 1048576 ))MiB" \
    "$(docker inspect -f 'oom={{.State.OOMKilled}} restarts={{.RestartCount}}' "$c")"
done
journalctl -k --since -1d | grep -i 'out of memory'      # убитые ядром процессы за сутки
```

Пик ближе 10–15 % к лимиту, `oom=true` или растущий `restarts` — поднимите лимит этой службы в override (у Node.js — вместе с
`--max-old-space-size`) и проверьте, что остальным проектам сервера память остаётся.

### Установка

Всё выполняет владелец на сервере; агенты разработки по SSH не ходят.

**1. Файлы `infra/prod` в `/opt/dozor/infra/prod`** (git на сервере не нужен: образы приходят из CI). На своей машине, в клоне
репозитория, на теге выпуска:

```sh
git archive --format=tar.gz -o dozor-prod.tgz <тег> infra/prod    # только файлы из git: без environment и backups
scp dozor-prod.tgz <пользователь>@<IP сервера>:/tmp/
```

На сервере (первая установка: `infra-nginx` каталог Dozor ещё не монтирует, распаковывать можно сразу на место):

```sh
mkdir -p /opt/dozor && tar -xzf /tmp/dozor-prod.tgz -C /opt/dozor && rm /tmp/dozor-prod.tgz
cd /opt/dozor/infra/prod && chmod +x dozor.sh
mkdir -p backups && sudo chown 70:70 backups && sudo chmod 700 backups
```

**Обновление файлов** — когда каталог `shared/nginx` уже смонтирован в `infra-nginx`. Новый архив нельзя распаковывать прямо на
место: ошибочный `dozor.conf` в смонтированном каталоге уронит все сайты при следующем перезапуске `infra-nginx`. Поэтому сначала
во временный каталог и проверка, потом замена, и при неудачной перезагрузке — сразу прежний файл:

```sh
INFRA=<каталог server-infra>
NEW=/opt/dozor/staging/<тег>
mkdir -p "$NEW" && tar -xzf /tmp/dozor-prod.tgz -C "$NEW"
# 1. новый конфиг сайта — во временном контейнере: текущие монтирования infra-nginx, но каталог Dozor из архива
mounts=$(docker inspect infra-nginx --format '{{range .Mounts}}{{if ne .Destination "/etc/nginx/sites/dozor"}}-v {{.Source}}:{{.Destination}}:ro {{end}}{{end}}')
docker run --rm --network infra-edge $mounts -v "$NEW/infra/prod/shared/nginx:/etc/nginx/sites/dozor:ro" \
  nginx:1.27-alpine nginx -t -c /etc/nginx/infra/nginx.conf
# 2. только после «test is successful»: копия действующего файла, затем замена (environment и backups в архиве нет, они остаются)
cp /opt/dozor/infra/prod/shared/nginx/dozor.conf /opt/dozor/dozor.conf.prev
cp -R "$NEW/infra/prod/." /opt/dozor/infra/prod/
# 3. перезагрузка; не прошла — сразу прежний файл и снова перезагрузка
sh "$INFRA/scripts/nginx-reload.sh" || {
  cp /opt/dozor/dozor.conf.prev /opt/dozor/infra/prod/shared/nginx/dozor.conf
  sh "$INFRA/scripts/nginx-reload.sh"
}
rm /tmp/dozor-prod.tgz
```

Затем порядок «Обновление с образами из CI» (раздел 4) без `git pull`. Если Dozor был снят с nginx через `dozor.conf.off` (шаг 6),
шаг 2 вернёт `dozor.conf` — сначала решите, нужен ли он (шаг 6).

**2. Файл окружения.** `cp environment.example environment && chmod 600 environment`, все секреты — как в разделе 3, вход в реестр —
как в «Образы из CI» (раздел 4). Для этого сервера:

```sh
DOZOR_IMAGE_PREFIX=ghcr.io/yunusmi/dozor-
DOZOR_VERSION=<тег выпуска>
DOZOR_COMPOSE_OVERRIDE=shared/compose.shared.yml
COMPOSE_PROFILES=proxy,site
DOZOR_APP_DOMAIN=app.dozor.run
DOZOR_STATUS_DOMAIN=status.dozor.run
# лендинг (профиль site); без него не задавайте
DOZOR_SITE_DOMAIN=dozor.run
PUBLIC_URL=https://app.dozor.run
STATUS_PUBLIC_URL=https://status.dozor.run
# публичный IP сервера и сети Docker (частные сети и так закрыты встроенным списком; здесь — явно)
CLOUD_PROBE_DENY_CIDRS=<IP сервера>/32,172.16.0.0/12,192.168.0.0/16,10.0.0.0/8
# пусто: в этом режиме не действует
DOZOR_BIND=
# пусто = 32mb; больше 48mb не ставьте: лимит контейнера 64 МиБ
DOZOR_REDIS_MAXMEMORY=
# пусто = 4 (override); больше — только вместе с лимитом worker
WORKER_PREFETCH=
```

Если у сервера есть публичный IPv6, допишите его в `CLOUD_PROBE_DENY_CIDRS` (`<адрес>/128`).

До запуска проверьте, что отдельная сеть nginx создана и не пересекается с сетями приложений.

```sh
docker network inspect infra-dozor --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}'
# Ожидается 172.29.74.0/29. У nginx должен быть адрес 172.29.74.2.
docker network ls -q | xargs docker network inspect --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}'
# подсеть <DOZOR_FRONT_PREFIX>.0/24 (по умолчанию 172.29.73.0/24) не должна пересекаться ни с одной из них;
# пересекается — DOZOR_FRONT_PREFIX=<другие три октета>, например 10.213.73
```

**3. Запуск Dozor.**

```sh
./dozor.sh check        # в том числе DOZOR_COMPOSE_OVERRIDE и сборка конфигурации
./dozor.sh pull && ./dozor.sh up
./dozor.sh smoke        # панель через 127.0.0.1:8080, статус — изнутри сети
docker network inspect infra-dozor --format '{{range .Containers}}{{.Name}} {{end}}'   # в списке есть dozor-proxy
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' $(docker ps -q --filter label=com.docker.compose.project=dozor)
```

**4. Изменение server-infra (одна строка) и пересоздание nginx.** Порядок важен: сначала сертификат, затем правка в репозитории
server-infra и его обычная доставка на сервер, затем проверка и пересоздание. Правка руками на сервере оставила бы рабочую копию
server-infra «грязной», и следующая доставка её затёрла бы или упала.

а) Сертификат на месте и покрывает оба имени — без него монтировать нельзя: nginx не стартует, и падают все сайты.

```sh
INFRA=<каталог server-infra>
ls "$INFRA/certs/dozor.run/"                                   # fullchain.pem и privkey.pem
openssl x509 -noout -ext subjectAltName -in "$INFRA/certs/dozor.run/fullchain.pem"
# ожидается: DNS:*.dozor.run, DNS:dozor.run (app.dozor.run и status.dozor.run покрывает *.dozor.run)
```

б) В **репозитории** server-infra, в `docker-compose.yml`, в конец списка `services.nginx.volumes`:

```yaml
      # Dozor: enable only after dozor-proxy runs in infra-dozor (/opt/dozor/infra/prod, ./dozor.sh up).
      - /opt/dozor/infra/prod/shared/nginx:/etc/nginx/sites/dozor:ro
```

Коммит и доставка на сервер тем же способом, что и прочие изменения server-infra (push в рабочую копию на сервере, её README).
На сервере: `git -C "$INFRA" status --short` пусто, `git -C "$INFRA" log -1` — этот коммит. Работающий `infra-nginx` от этого не
меняется: новые монтирования действуют только после пересоздания.

в) Проверка во временном контейнере с **полным** набором монтирований: текущие монтирования `infra-nginx` и каталог Dozor.
Работающий nginx не затрагивается.

```sh
mounts=$(docker inspect infra-nginx --format '{{range .Mounts}}{{if ne .Destination "/etc/nginx/sites/dozor"}}-v {{.Source}}:{{.Destination}}:ro {{end}}{{end}}')
echo "$mounts"     # сверьте со списком volumes сервиса nginx в docker-compose.yml: всё, кроме строки Dozor
docker run --rm --network infra-edge $mounts \
  -v /opt/dozor/infra/prod/shared/nginx:/etc/nginx/sites/dozor:ro \
  nginx:1.27-alpine nginx -t -c /etc/nginx/infra/nginx.conf
# ожидается: syntax is ok / test is successful
```

г) Только после успешной проверки — пересоздание (короткий перерыв всех сайтов, секунды):

```sh
cd "$INFRA" && docker compose up -d nginx
docker ps --filter name=infra-nginx --format '{{.Status}}'     # Up …, через полминуты (healthy)
```

Дальнейшие изменения `dozor.conf` — только по шагу «Обновление файлов» (шаг 1) с `nginx-reload.sh`, без пересоздания.

DNS (`app.dozor.run`, `status.dozor.run`, `dozor.run`, `www.dozor.run` → `<IP сервера>`, проксирование Cloudflare, SSL Full (strict), HSTS зоны выключен) и
адреса в `WATCHDOG_URLS` сторожа server-infra — отдельный шаг владельца.

**5. Проверка напрямую, минуя Cloudflare.**

```sh
R='--resolve app.dozor.run:443:127.0.0.1'
curl -sk $R -o /dev/null -w '%{http_code}\n' https://app.dozor.run/                                      # 200
curl -sk $R https://app.dozor.run/api/v1/openapi.json | head -c 60; echo                                   # {"openapi":…
curl -sk $R -o /dev/null -w '%{http_code}\n' https://app.dozor.run/public/v1/smoke-check-no-such-page     # 404 (API с базой)
curl -skI $R https://app.dozor.run/ | grep -ci '^strict-transport-security: max-age=31536000'             # 1
curl -sk $R --http1.1 --max-time 5 -o /dev/null -w '%{http_code}\n' -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://app.dozor.run/ws    # не 502/504
curl -sk --resolve status.dozor.run:443:127.0.0.1 -o /dev/null -w '%{http_code}\n' https://status.dozor.run/ # 404 (своя страница)
curl -s --resolve app.dozor.run:80:127.0.0.1 -o /dev/null -w '%{http_code}\n' http://app.dozor.run/        # 301
curl -sk --resolve dozor.run:443:127.0.0.1 -o /dev/null -w '%{http_code}\n' https://dozor.run/               # 200 (лендинг)
curl -sk --resolve www.dozor.run:443:127.0.0.1 -o /dev/null -w '%{http_code} %{redirect_url}\n' https://www.dozor.run/  # 301 https://dozor.run/
# heartbeat без зоны limit_req: 150 запросов подряд с одного адреса — один и тот же ответ API на несуществующий токен
# (обычно 404), без 429 (для сравнения тот же цикл на /public/v1/smoke-check-no-such-page даёт 429 после ~120)
for i in $(seq 150); do curl -sk $R -o /dev/null -w '%{http_code}\n' https://app.dozor.run/api/v1/heartbeat/smoke-no-such-token; done | sort | uniq -c
```

Затем проверки других сайтов из раздела «Проверка» `CLAUDE.md` server-infra: пересоздание nginx касается всех. После переключения
DNS — `./dozor.sh smoke https://app.dozor.run https://status.dozor.run`, `curl -sI https://app.dozor.run/ | grep -ci
'^strict-transport-security'` (через Cloudflare тоже 1) и адрес клиента в `./dozor.sh logs api` (не адрес `infra-nginx` и не
Cloudflare).

**6. Откат.**

- **Быстро снять Dozor с nginx, не трогая другие сайты (временно):** nginx подключает лишь файлы `*.conf`, поэтому
  ```sh
  mv /opt/dozor/infra/prod/shared/nginx/dozor.conf /opt/dozor/infra/prod/shared/nginx/dozor.conf.off
  sh "$INFRA/scripts/nginx-reload.sh"
  ```
  Вернуть — обратный `mv` и тот же `nginx-reload.sh`. Это **временно**: следующее «Обновление файлов» (шаг 1) снова положит
  `dozor.conf` из архива. Пока Dozor должен оставаться снятым, после `cp -R` в шаге 1 повторяйте `mv` до `nginx-reload.sh`, а для
  постоянного отключения уберите монтирование (ниже).
- **Убрать монтирование (постоянно):** в репозитории server-infra удалить строку Dozor из `docker-compose.yml`, коммит и доставка на
  сервер как в шаге 4б, затем проверка без каталога Dozor и пересоздание nginx:
  ```sh
  mounts=$(docker inspect infra-nginx --format '{{range .Mounts}}{{if ne .Destination "/etc/nginx/sites/dozor"}}-v {{.Source}}:{{.Destination}}:ro {{end}}{{end}}')
  docker run --rm --network infra-edge $mounts nginx:1.27-alpine nginx -t -c /etc/nginx/infra/nginx.conf
  cd "$INFRA" && docker compose up -d nginx
  ```
- **Остановить Dozor:** `./dozor.sh down` (данные в томах остаются). `infra-nginx` продолжает работать: имя `dozor-proxy` у него
  берётся при каждом запросе, имена Dozor отвечают 502, остальные сайты не затронуты.
- **Откат версии Dozor** — раздел 7, как обычно.
- **Не выключайте override на этом сервере** (`DOZOR_COMPOSE_OVERRIDE=` и `./dozor.sh up`): `proxy` вернётся к обычному режиму и
  попытается занять порты 80 и 443 `infra-nginx`, а службы — без лимитов памяти.

## 4. Обновление

Ниже — сборка на сервере. С образами из CI порядок тот же, только вместо `./dozor.sh build` — `./dozor.sh pull`
(подраздел «Образы из CI»).

```sh
cd /opt/dozor && git pull
cd infra/prod
./dozor.sh backup      # копия перед обновлением
./dozor.sh migrate status > migrations-before.txt   # что применено до обновления: нужно для отката
./dozor.sh build       # новый тег
# в environment: DOZOR_VERSION=<новый тег> (старый запишите: он нужен для отката)
./dozor.sh up          # миграции, затем API, затем worker
./dozor.sh smoke
```

Перед обновлением прочитайте заметки к выпуску в `docs/STATUS.md` («Operations notes for production»): некоторые миграции строят
индексы и требуют тихого окна, после некоторых нужны разовые команды (например, `refresh_continuous_aggregate` после 0003-98).
Состояние миграций: `./dozor.sh migrate status`.

Миграции запускает разовая служба `migrate` при каждом `up` (`pnpm --filter @dozor/database db:migrate` внутри образа, роль
`dozor_owner`, подключение к `127.0.0.1` в сетевом пространстве postgres). Это временное решение: скрипты `db:*` рассчитаны на
локальную базу; полноценный production-раннер миграций — пункт задачи T-122.

### Образы из CI

Сборка всех образов (api, worker, status, web, admin, site, migrate) требует 4+ ГБ RAM и 10–20 минут. На маленьком сервере её
делает GitHub Actions (`.github/workflows/release-images.yml`): образы для linux/amd64 публикуются в GitHub Container Registry, а
сервер их только скачивает. Сборка на сервере (`./dozor.sh build`) остаётся запасным путём: для неё `DOZOR_IMAGE_PREFIX` пустой.

**При сборке на сервере образы Dozor не скачиваются никогда.** Их локальные имена `dozor/<служба>:<тег>` — это имена Docker Hub, а тег
состоит из первых 12 символов хеша коммита и виден всем в открытом репозитории. Владелец пространства `dozor` на Docker Hub мог бы подсунуть образ,
которого нет на сервере. Поэтому при пустом `DOZOR_IMAGE_PREFIX` (или `dozor/`) `dozor.sh` добавляет к каждой команде compose
(`up`, `run`, разовые `migrate`, зависимости `run`, `./dozor.sh compose ...`) ещё один файл, последним после `DOZOR_COMPOSE_OVERRIDE`:
временный, с `pull_policy: never` для семи служб Dozor (`compose pull` их пропускает). В этом режиме `./dozor.sh compose` отклоняет параметры `--pull` и `--policy`, чтобы сохранить запрет скачивания. Перед `up`, `migrate`, `db-roles`,
`renew-certs`, `rotate-key` и `restore` в базу `dozor` скрипт проверяет, что все образы Dozor включённых профилей есть на сервере;
если нет — останавливается с ошибкой до любых изменений и называет образ и `./dozor.sh build`. Сторонние образы (TimescaleDB, Redis,
RabbitMQ, Caddy) скачиваются, как раньше, при отсутствии: они закреплены по digest, и в обоих режимах скрипт отказывается запускать
службы, если какой-то сторонний образ указан без `@sha256:` (например, в override). В режиме реестра (`DOZOR_IMAGE_PREFIX` задан)
образы Dozor берутся только из этого реестра: `./dozor.sh pull` или `up`, если образа тега нет. Режим определяет строка
`DOZOR_IMAGE_PREFIX` в `environment`: одноимённая переменная shell его не меняет.

**Запуск сборки** (на сервере ничего не нужно):

- **тег выпуска**: `git tag v1.2.0 && git push origin v1.2.0` (любой тег вида `v*`) — образы получают теги `v1.2.0` и первые
  12 символов коммита (как у `./dozor.sh build`);
- **вручную**: GitHub → Actions → «Release images» → Run workflow, выберите ветку или тег. Поле `version` — дополнительный тег
  образов (например `test-1`); пусто: на теге — его имя, на ветке — только 12 символов коммита. Тег вида `v<цифра>…` на ветке
  отклоняется: тег выпуска ставится только git-тегом (или запуском на этом теге).

Имена: `ghcr.io/<владелец репозитория в нижнем регистре>/dozor-<служба>:<тег>`. В сводке запуска (Summary) напечатаны готовые
строки `DOZOR_IMAGE_PREFIX` и `DOZOR_VERSION` для `environment`. Если хоть один образ не собрался, ничего не публикуется. Сбой
уже во время публикации (сеть, реестр) может оставить часть образов тега опубликованной: тогда `./dozor.sh pull` этого тега на
сервере падает и до `up` дело не доходит — запустите сборку ещё раз. Повторный
запуск с тем же тегом перезаписывает образы этого тега. Слои кэшируются в кэше GitHub Actions; запуск на теге видит кэш своего
тега и ветки по умолчанию, поэтому ручной запуск на `main` ускоряет сборку следующих выпусков.

Адреса лендинга при сборке — переменные репозитория `PUBLIC_APP_URL` и `PUBLIC_SITE_URL` (Settings → Secrets and variables →
Actions → Variables), только `https://`; без них `https://app.dozor.run` и `https://dozor.run`. Значения этих переменных в
`environment` на образы из CI не влияют.

**Вход в реестр на сервере — один раз, вручную.** Исходный код открыт под лицензией MIT. Для загрузки закрытых пакетов GHCR серверу нужен токен
только на чтение. Если доступа к пакетам нет, оставьте `DOZOR_IMAGE_PREFIX` пустым и соберите образы командой `./dozor.sh build`.

Для входа в GHCR выполните следующие шаги.

1. GitHub → Settings → Developer settings → Personal access tokens → **Tokens (classic)** → Generate new token (classic): одно
   право `read:packages`, срок — на ваше усмотрение (реестр контейнеров принимает только classic-токены).
2. На сервере, под пользователем, который запускает `./dozor.sh`:
   ```sh
   docker login ghcr.io --username <ваш логин GitHub>
   # токен вставьте в ответ на запрос Password — не в командную строку (она попадает в историю shell)
   ```
   Docker хранит вход в `~/.docker/config.json` этого пользователя (без помощника учётных данных — в открытом виде, base64):
   права файла 600, токен только на чтение пакетов. **В `environment`, в репозиторий и в скрипты токен не пишите.**
3. В `environment`: `DOZOR_IMAGE_PREFIX=ghcr.io/<владелец>/dozor-` и `DOZOR_VERSION=<тег>`, затем `./dozor.sh check`.

Истёк или отозван токен — `./dozor.sh pull` отвечает `unauthorized` или `denied`: выпустите новый и повторите `docker login
ghcr.io`. Закрыть серверу доступ — удалить токен на GitHub. Видимость пакетов (Packages на странице владельца → пакет →
Package settings) настраивается отдельно от видимости репозитория.

**Обновление с образами из CI:**

```sh
cd /opt/dozor && git pull     # compose.yml и скрипты — не старше образов
cd infra/prod
# в environment: DOZOR_VERSION=<новый тег> (старый запишите: он нужен для отката)
./dozor.sh backup             # копия перед обновлением
./dozor.sh pull               # образы Dozor включённых профилей этого тега
./dozor.sh migrate status > migrations-before.txt   # применённые миграции (up) и новые выпуска (down): нужно для отката
./dozor.sh up                 # миграции, затем API, затем worker
./dozor.sh smoke
```

Заметки к выпуску в `docs/STATUS.md` читаются так же, как при сборке на сервере. Откат — раздел 7: прежний `DOZOR_VERSION`,
`./dozor.sh pull` (если образ прежнего тега удалён с сервера) и `./dozor.sh up`; старые теги остаются и в реестре.

## 5. Резервные копии

- Служба `backup` делает `pg_dump` (custom format) сразу после старта и затем каждые `DOZOR_BACKUP_INTERVAL_HOURS` часов
  (по умолчанию 24) в каталог `DOZOR_BACKUP_DIR` (по умолчанию `infra/prod/backups`), файлы старше `DOZOR_BACKUP_KEEP_DAYS` дней
  (по умолчанию 14) удаляются. Перед публикацией копии `pg_restore --file=/dev/null` читает данные архива.
  Каталог должен поддерживать жёсткие ссылки. Если две копии получают одинаковое имя в одну секунду, вторая завершится
  с ошибкой. Существующий архив сохранится. Повторите команду с новой меткой времени.
- Копия вручную: `./dozor.sh backup`.
- Каталог копий: владелец `70:70`, права `0700` (раздел 3); файлы копий создаются с правами только для владельца каталога.
- **Копии на том же диске не спасают от потери сервера.** Копируйте каталог `backups` на другую машину или в хранилище (например,
  `rclone` или `rsync` по cron) — это остаётся на вашей стороне. Облако dozor.run делает так: каталог смонтирован только для
  чтения в службу `infra-backup-sync` общего репозитория `server-infra`, она каждые 30 минут зеркалирует его в закрытый бакет
  Cloudflare R2 (`<префикс>/dozor/`) и удаляет там копии старше 14 дней. Восстановление из копии бакета проверено 2027-01-01.
- Отдельно храните: файл `environment` (пароли и `ENCRYPTION_KEY`). Сертификаты (тома `ca`, `certs`) копировать не обязательно:
  на новом сервере задача `certs` выпустит новые.
- Redis (захваты запусков) и RabbitMQ (очереди) не копируются: их состояние восстанавливается само; сообщения в очередях на момент
  аварии теряются, outbox в базе отправит неотправленные оповещения повторно.

## 6. Восстановление

```sh
ls backups/
./dozor.sh restore dozor-20261221T030000Z.dump            # заменяет базу dozor; спросит имя базы для подтверждения
./dozor.sh restore dozor-20261221T030000Z.dump dozor_check  # пробное восстановление в отдельную базу, приложения не трогает
```

Копия с другой машины: файл кладётся в каталог копий с именем вида `dozor-ГГГГММДДTччммссZ.dump` (другие имена не принимаются),
владельцем 70 и правами 0600:

```sh
sudo install -o 70 -g 70 -m 600 /tmp/dozor-20261221T030000Z.dump backups/
```

Восстановление в `dozor` останавливает worker, api, web, status и службу `backup` (чтобы её очередная копия не легла на
полувосстановленную базу), **сначала делает страховочную копию текущей базы** (обычный файл `dozor-<время>.dump` в том же
каталоге), затем удаляет базу, создаёт её заново (расширения, владелец, права как при первой установке), выполняет
`timescaledb_pre_restore()`, `pg_restore`, `timescaledb_post_restore()`, `ANALYZE` и запускает всё снова (`up` запускает и
`backup`). Всё, что записано после копии, теряется. Копия восстанавливается только в ту же версию TimescaleDB (2.17.2) и тем же
ролям (они создаются из `environment`). Пробную базу удалите после проверки:
`./dozor.sh compose exec -u postgres postgres psql -c 'DROP DATABASE dozor_check'`.

На новом сервере: установка по разделу 3 с тем же `environment`, затем `./dozor.sh restore <файл>`.

### Проверка восстановления на тестовых данных

Из корня клона с Docker выполните:

```sh
sh infra/prod/backup/operations.test.sh
node infra/prod/backup/rehearse.mjs
```

Первая команда проверяет параметры сборки, права RabbitMQ и лимит сообщений с подставными CLI.
Вторая требует уже загруженный образ TimescaleDB с digest из службы `backup` в `compose.yml`. Она создаёт одноразовый
контейнер без внешней сети, с данными в памяти. Внутри создаются тестовые роли и гипертаблица с 2 000 строками.
Проверяются отдельная база, замена тестовой базы, страховочная копия, права, повреждённый архив, совпадение имён
и отказ `pg_dump` по расписанию. Это проверка механизма. Восстановление настоящей копии с вашими миграциями
проверьте отдельно на изолированном сервере с теми же версиями, правами и ключами.

## 7. Откат

Образы прежних тегов остаются на сервере; удаляйте старые только после нескольких спокойных дней (`docker image ls 'dozor/*'`,
образы из CI — `docker image ls 'ghcr.io/*/dozor-*'`). Образ из CI, удалённый с сервера, вернёт `./dozor.sh pull` прежнего тега.
Образ сборки на сервере (`dozor/*`) не скачивается никогда (раздел 4, «Образы из CI»): удалённый придётся собрать заново из того же
коммита.

**Без отката схемы** (обычный случай). Большинство миграций совместимы с предыдущей версией приложения (порядок миграция → API →
worker), поэтому схему обычно не откатывают; исключения и особые шаги — в заметках `docs/STATUS.md` (например, 0004-11: старая
версия API теряет команды приглашения при повторной отправке).

1. В `environment` верните прежние значения `DOZOR_VERSION` и `DOZOR_REGIONS`.
2. `./dozor.sh up` — контейнеры пересоздаются на прежних образах. Служба `migrate` прежней версии новых миграций не знает и ничего
   не трогает.

**С откатом схемы** — только если заметки к выпуску прямо говорят об этом (пример: 0004-12 в `docs/STATUS.md`). Порядок важен:
откатывает миграцию только образ, который её знает, то есть **новый**, и это делается, пока `DOZOR_VERSION` ещё новый.

1. `./dozor.sh backup`.
2. При ещё новом `DOZOR_VERSION`: `./dozor.sh migrate rollback` — останавливает worker и api (новое приложение не должно работать
   на старой схеме), откатывает **одну** миграцию и печатает состояние. Повторите столько раз, сколько миграций добавил выпуск:
   сравните вывод с `migrations-before.txt` (раздел 4); каждая миграция обратима.
3. В `environment` верните прежние значения `DOZOR_VERSION` и `DOZOR_REGIONS`, затем `./dozor.sh up` (worker и api стартуют на прежних образах после
   `migrate`, которой больше нечего применять).

Если откат прервался, оставьте API и worker остановленными. Выполните `./dozor.sh migrate status` на новом образе
и сравните с `migrations-before.txt`. При взаимной блокировке с обновлением агрегатов TimescaleDB (`40P01`) проверьте,
что транзакция отменена и нужная миграция по-прежнему применена, прежде чем повторять один шаг.
При расхождении состояния с журналом миграций остановитесь и проверьте схему. Для восстановления повреждённых
данных используйте проверенную копию (раздел 6) на прежней версии. После возврата запустите `./dozor.sh smoke`
и проверьте `./dozor.sh ps`.

## 8. Журналы и состояние

```sh
./dozor.sh ps                   # состояние и healthcheck всех служб
./dozor.sh logs api worker      # журналы (json-file, по 5 файлов по 10 МБ на службу)
./dozor.sh compose exec rabbitmq rabbitmq-diagnostics status
./dozor.sh compose exec -u postgres postgres psql -d dozor   # консоль базы (суперпользователь, осторожно)
```

Веб-интерфейс RabbitMQ слушает только внутри контейнера (`127.0.0.1:15672`). При необходимости:
`./dozor.sh compose exec rabbitmq rabbitmqctl list_queues -p dozor name messages consumers`.

Журналы приложений не содержат паролей и токенов. Статический сервер `web` не пишет журнал запросов вовсе.

## 9. Пароли и сертификаты

- Смена паролей базы (`DOZOR_PG_SUPERUSER_PASSWORD`, `DOZOR_PG_OWNER_PASSWORD`, `DOZOR_PG_APP_PASSWORD`,
  `DOZOR_PG_SYSTEM_PASSWORD`, `DOZOR_PG_OPERATOR_PASSWORD`): новые значения в `environment`, затем **одна команда** `./dozor.sh db-roles`. Она по порядку
  пересоздаёт контейнер postgres с новыми значениями (данные остаются в томе), применяет пароли к ролям (`provision.sh roles-only`)
  и выполняет `up`, который пересоздаёт API, worker и backup. Порядок важен: роли берут пароли из окружения контейнера postgres,
  поэтому до его пересоздания `db-roles` применил бы старые. Во время смены API и worker на несколько секунд теряют соединение с
  базой и переподключаются; при смене пароля суперпользователя healthcheck postgres между пересозданием и обновлением ролей
  кратко «unhealthy» — это ожидаемо.
- [Включение панели, проверка доступа, первый ключ и SSH-туннель](operator/README.md)
- Роли панели оператора (T-197): `dozor_operator` — вход только для API панели оператора (`DATABASE_OPERATOR_URL`), без
  BYPASSRLS, к таблицам компаний прав нет, читает их только через агрегатные функции; `dozor_stats` — без входа и без пароля,
  владелец этих функций. `dozor_owner` состоит в `dozor_stats` с INHERIT FALSE, SET TRUE (единственное членство ролей Dozor:
  миграции передают ему функции). **Обновление существующей установки до версии с T-197:** сначала добавьте
  `DOZOR_PG_OPERATOR_PASSWORD` в `environment` (`openssl rand -hex 32`), затем `./dozor.sh db-roles` — и только потом
  обновление с миграциями (миграция 0004-24 без этих ролей не пройдёт, healthcheck postgres до `db-roles` — «unhealthy»).
  Миграция 0004-25 строит индекс по outbox внутри транзакции: на большой базе запускайте в тихое окно.
- Смена паролей RabbitMQ (`dozor_api`, `dozor_worker`): новое значение и `./dozor.sh up` — `rabbitmq-init` применит его.
  Пароль администратора меняется командой `rabbitmqctl change_password dozor_admin` в контейнере.
- Права RabbitMQ (`rabbitmq/provision.sh`): у `dozor_api` запись в `amq.default` (одобрено владельцем): через неё API кладёт
  результаты агентов в очередь `dozor.agent.results` и отвечает на команды «запустить сейчас». Это технически позволяет API публиковать в любую очередь виртуального хоста `dozor`;
  у API также есть права на настройку, запись и чтение для `dozor.realtime` (пересылка событий между процессами API),
  `dozor.agent.commands` (запуск проверки по команде) и его очередей `amq.gen-*`. Запрет записи в `dozor.realtime`
  сломает пересылку событий. Worker управляет `dozor.*`, `amq.gen-*` и `amq.default`. Максимальный размер сообщения — 256 КиБ.
- Смена пароля Redis: новое значение и `./dozor.sh up`.
- Ротация `ENCRYPTION_KEY` — только по шагам ниже («Ротация ключа шифрования»), никогда одной правкой.
- Сертификаты внутренней сети: УЦ на 10 лет, серверные на ~10 лет; задача `certs` перевыпускает серверный сертификат, если до
  конца срока меньше 60 дней, но службы читают его только при запуске. Принудительный перевыпуск с перезапуском:
  `./dozor.sh renew-certs`. Срок УЦ печатается в журнале `certs` (`./dozor.sh logs certs`).

### Ротация ключа шифрования (`ENCRYPTION_KEY`)

`ENCRYPTION_KEY` — список ключей `<id>:<active|decrypt>:<ключ>` через запятую. Активный ключ ровно один: им шифруется всё новое;
ключи `decrypt` только читают. В каждом зашифрованном значении записан id ключа, которым оно зашифровано.

**Почему не одной правкой.** `./dozor.sh up` пересоздаёт контейнеры по очереди (API раньше worker). Если сразу сделать новый ключ
активным, новый API уже пишет под `k2`, а старый worker ещё не знает `k2`: письма-приглашения из outbox теряются, проверки с
секретами падают с `runner.secret_unreadable`. Поэтому ключ сначала становится **читаемым везде**, и только потом — активным.

Подготовка: `./dozor.sh backup`; новый ключ `openssl rand -base64 32` с **новым** id (например `k2`; id прежних ключей не
используйте повторно); сохраните его вместе со старым в менеджере паролей. Образ worker должен содержать задание перешифровки
(T-436): `./dozor.sh rotate-key --dry-run` должен печатать отчёт, а не ошибку.

1. **Новый ключ — только для чтения.** `ENCRYPTION_KEY=k1:active:<старый>,k2:decrypt:<новый>`, затем `./dozor.sh up` и дождитесь,
   что все службы healthy. Под `k2` ещё ничего не записано, но каждый экземпляр уже умеет его читать.
2. **Переключение.** `ENCRYPTION_KEY=k2:active:<новый>,k1:decrypt:<старый>`, затем `./dozor.sh up`, снова до healthy. Новое
   пишется под `k2`, старое читается под `k1`.
3. **Перешифровка.** Сначала `./dozor.sh rotate-key --dry-run` (ничего не пишет: показывает, сколько значений под каким ключом и
   какие не расшифровываются), затем `./dozor.sh rotate-key`. Повторяйте `./dozor.sh rotate-key`, пока последняя строка отчёта не
   станет `result: DONE` (код выхода 0; 3 — ещё остались строки, 1 — сбой, подробности в журнале команды). Задание идёт по каждой
   компании в её собственной области доступа (RLS) и по каждому её участнику, порциями (`--batch`, по умолчанию 100 строк на
   транзакцию), и перезаписывает значение только если оно не изменилось с момента чтения: изменённое за это время значение
   остаётся и попадёт в следующий проход (`conflicts`). Каждая перезапись — строка журнала аудита компании (или журнала учётной
   записи для TOTP) с действием `system.rekey`, в ней только id ключей «до» и «после». В отчёте и журнале нет ни одного значения.
   - `unreadable` больше нуля — значение зашифровано ключом, которого нет в `ENCRYPTION_KEY`, или повреждено. Ключи не удаляйте;
     id строк — в отчёте.
   - Ожидающие письма-приглашения (`outbox.invite_email.token pending`) задание не переписывает (ни у одной роли нет права менять
     содержимое outbox). Такое письмо уходит за минуты; если почтовый сервер недоступен, оно ждёт повторов, пока не уйдёт или не
     будет закрыто окончательно. Дождитесь, пока их счётчик под `k1` станет 0, и повторите `rotate-key`.
   - Перешифрованные секреты в панели выглядят изменёнными в момент перешифровки (поле «изменено» берётся из записи значения).
4. **Удаление старого ключа.** Сначала `./dozor.sh rotate-key count`: от имени суперпользователя (только чтение) он считает **все**
   строки по id ключа, в том числе учётные записи, которые не состоят ни в одной компании, — их задание шага 3 не видит (ни у одной
   роли приложения нет права их перечислить). В строках `secret_values`, `checks`, `user_credentials` и
   `outbox.invite_email.token pending` не должно остаться `k1`. Затем `ENCRYPTION_KEY=k2:active:<новый>` и `./dozor.sh up`.
   Пока `count` показывает TOTP под `k1` у учётной записи без компании, `k1` не удаляйте: такой пользователь потерял бы второй
   фактор. Он может выключить и снова включить двухфакторную защиту в профиле (новый секрет шифруется ключом `k2`).

**Что нельзя перешифровать.** Некоторые значения не хранятся зашифрованными, а вычисляются из ключа (MAC). Пока ключ есть в
`ENCRYPTION_KEY`, они проверяются; после шага 4 всё, что выпущено под `k1`, перестаёт действовать. Выпустите их заново **между
шагами 2 и 4**:

- **Коды из писем** (подтверждение почты, вход, смена адреса) живут минуты. Выждите после шага 2 час; код, выпущенный под `k1` и
  введённый после шага 4, отклоняется — пользователь запрашивает новый.
- **Резервные коды второго фактора.** Набор, созданный до шага 2, после шага 4 не принимается. `count` показывает
  `backup_codes.code_hash unused` под `k1`: попросите этих пользователей создать новый набор в профиле до шага 4. Иначе при потере
  телефона войти будет нечем (сам TOTP перешифрован и работает).
- **Секреты вебхуков подписчиков страниц статуса.** После шага 2 каждое обновление подписывается и новым, и старым секретом
  (`X-Dozor-Signature` с двумя `v1=`), получатель продолжает проверять своим. После шага 4 подписи старым секретом нет: подписчик,
  подписавшийся до шага 2, должен подписаться заново (подтверждение пришлёт новый секрет). Сообщите подписчикам заранее.
- **Вебхуки собственных Telegram-ботов компаний.** Секрет вебхука выводится из ключа; после шага 2 принимаются оба. После шага 4
  вебхук, зарегистрированный под `k1`, отклоняется, пока канал не зарегистрирован заново: между шагами 2 и 4 в каждой компании с
  собственным ботом сохраните настройки Telegram-канала или запустите его проверку (тестовое сообщение) — это регистрирует вебхук
  под новым ключом. Иначе бот перестанет принимать нажатия и команды.
- Кнопки «Беру» в уже отправленных сообщениях Telegram после шага 4 отвечают «Кнопка недействительна» — инцидент подтверждают в
  приложении. Коды привязки Telegram живут минуты, ключи идемпотентности — сутки: выждите сутки после шага 2.

**Откат** на шагах 1–3 — теми же шагами в обратном порядке (активным снова становится `k1`, `k2` остаётся `decrypt`, пока под ним
что-то записано). После шага 4 пути назад нет. Старый ключ храните вне сервера, пока есть резервные копии, сделанные до шага 3:
чтобы восстановить такую копию, добавьте его обратно как `decrypt`.

**Если ключ утёк.** Ротация защищает только то, что будет скопировано после шага 4: копия базы, снятая раньше, вместе с утёкшим
ключом раскрывает всё, что в ней было. Если могла утечь и база (или её резервная копия), поменяйте сами секреты: значения секретов
компаний у их владельцев, токены heartbeat-проверок, TOTP (пользователи заново включают второй фактор) и резервные коды, а
незакрытые приглашения отправьте повторно (новая ссылка отменяет старую).

## 10. Что ещё не готово

- **iOS-приложение** не собиралось (нет Mac); push для iOS (APNs) настраивается, но не проверен. Android собирается отдельно.
- Адрес посетителя страниц статуса доходит до API (лимит запросов с одного адреса считается по посетителю) только с задачей T-408
  (`STATUS_TRUSTED_PROXIES`); `compose.yml` и `environment` к ней уже готовы. Пока T-408 не в сборке, все посетители статуса для
  API — один адрес, и при большом трафике возможны ответы 429.
- Нет маршрута готовности API (readiness): healthcheck и smoke проверяют только, что API отвечает; доступность базы видна по
  `./dozor.sh ps` и по ответу `/public/v1/...` в smoke.
- Общий Telegram-бот не рассылает (Q-114), собственные боты компаний работают.
- Миграции через скрипты разработки (см. раздел 4); production-раннер, подпись образов агента, Helm
  в CI, публикация чарта агента — задача T-122.
- Собственные домены клиентов для страниц статуса (Q-67), выбор места хранения учётных данных оператора (Q-24) и другие открытые
  вопросы — `docs/OWNER_QUESTIONS.md` и `TASKS.md`.
- Полный прогон E2E, qa-live и итоговый аудит безопасности (T-121) ещё впереди.
