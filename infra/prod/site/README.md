# Публикация сайта и справки

Сборка Astro создаёт статические страницы на русском и английском. Панель ссылается на справку по адресам https://docs.dozor.run/ и https://docs.dozor.run/en/. Сборка для этих доменов использует `PUBLIC_APP_URL=https://app.dozor.run` и `PUBLIC_SITE_URL=https://dozor.run` по умолчанию.

Из корня репозитория запустите команды в чистом каталоге сборки.

```sh
pnpm --filter @dozor/site test
pnpm --filter @dozor/site build
node infra/prod/site/split.mjs ./site-release
node infra/prod/site/verify.mjs ./site-release
```

Для split.mjs укажите ещё не существующий каталог. Команда verify.mjs проверяет уже собранные файлы и ссылки. Получатся два корня для статического хостинга.

| Домен | Каталог | Примеры |
| --- | --- | --- |
| dozor.run | site-release/dozor.run | /, /en/, /privacy/, /terms/, /en/privacy/, /en/terms/ |
| docs.dozor.run | site-release/docs.dozor.run | /install/, /en/backup/, /api/ |

Правовые страницы живут только на dozor.run. Каждый домен получает свою копию `_astro` и файлов favicon.ico, apple-touch-icon.png и og-image-1200x630.png из корня сборки. Любой другой каталог или файл в сборке split.mjs отклоняет, например 404.html, карту сайта или robots.txt: их нужно явно разместить для нужного домена в split.mjs и verify.mjs. Проверка раскладки: `node --test infra/prod/site/`.

Оба каталога содержат собственные копии стилей, шрифтов и иконок. Раздавайте `index.html` для каталога и возвращайте HTTP 404 для неизвестных путей. Сохраняйте обе языковые версии и завершающий слеш. Включите HTTPS для обоих доменов. HTML нужно перепроверять при обновлении, а файлы с хешем в `_astro` можно кешировать надолго.

На общем сервере сначала подготовьте DNS и сертификат для docs.dozor.run. Любое новое монтирование и изменение общего nginx проведите через server-infra по инструкции этого репозитория. Действующий контейнер site раздаёт исходную сборку вместе с /docs/. Для отдельного домена справки потребуется статический корень из таблицы или эквивалентное сопоставление путей с /docs/ и /en/docs/. До переключения проверьте HTTP 200 по обоим языковым адресам, загрузку стилей и ссылку на вход. Для отката верните оба корня предыдущего выпуска.

## Страницы ошибок

Страницы 404, 429, 502, 503 и 504 веб-сервера собирает `node infra/prod/site/error-pages.mjs` из `packages/ui/src/error-page` (T-540, ERRORS.md). Руками их не правят: после изменения компонента, текстов или стилей запустите скрипт и закоммитьте результат. `node --test infra/prod/site/` падает, если копия устарела.

| Что | Где |
| --- | --- |
| Страницы nginx, русский и английский | `infra/prod/shared/nginx/_dozor_error/<код>.<язык>.html`, подключает `dozor-error-pages.inc` |
| Страница 5xx в Caddy | блок между метками в `infra/prod/shared/Caddyfile` и `infra/prod/caddy/Caddyfile` |
| 404 сайта и справки | `apps/site/src/pages/404.astro` и `en/404.astro` берут ту же страницу; split.mjs кладёт `404.html` и `en/404.html` на оба домена |
| 404 и 410 статус-страницы | `apps/status/src/components/error-screen.generated.ts` |
| Маршруты демо | `map $dozor_demo_route` между метками в `infra/prod/shared/nginx/dozor.conf`: первые сегменты маршрутов фич `apps/web`. Демо отдаёт свою страницу только на них и на `/`, на остальные адреса 404 со страницей. После нового маршрута в панели запустите скрипт |

Страница работает без скриптов и внешних файлов, у неё своя CSP `default-src 'none'; style-src 'unsafe-inline'`, она не индексируется, у 5xx `Cache-Control: no-store` и обновление раз в 10 секунд. Язык берётся из `/en/` или `?lang=en` в адресе, иначе из `Accept-Language`. Страницу получает только запрос браузера (GET или HEAD с `text/html` в `Accept`). API, `/ws`, `/agent`, пинги heartbeat и get.dozor.run отвечают как раньше.

Проверка на работающем сервере только чтением: `node infra/prod/site/error-pages.smoke.mjs`. Для локального стенда добавьте `--connect 127.0.0.1:<порт> --http`, а с остановленным приложением ещё `--down`. Изменение общего nginx проводится через server-infra и только с согласия владельца.

Если вы размещаете сайт на собственном домене, задайте другой `PUBLIC_SITE_URL` во время сборки и раздавайте весь `apps/site/dist` единым корнем, без split.mjs. Ссылки сайта в этом случае ведут на /docs/ и /en/docs/.
