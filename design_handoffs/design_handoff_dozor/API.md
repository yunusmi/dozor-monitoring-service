# Dozor — API

База: `https://dozor.dev/api/v1` (регион определяется по org). JSON, ошибки — `{error:{code,message,field?}}`. Аутентификация: cookie-сессия (веб), Bearer access/refresh (мобильные), Bearer API-токен (CI, Terraform). Все мутирующие запросы пишут в `audit_log`. Идемпотентность — заголовок `Idempotency-Key` для POST.

## Аутентификация
```
POST /auth/signup            {email, password}                 → 201, письмо с кодом
POST /auth/verify-email      {email, code}
POST /auth/login             {email, password}                 → {mfa_required?} | session
POST /auth/mfa               {code | backup_code}
POST /auth/password/forgot   {email}
POST /auth/password/reset    {token, password}
POST /auth/oauth/{github|google}/callback
GET  /me · PATCH /me         (имя, часовой пояс, язык)
GET  /me/sessions · DELETE /me/sessions/{id}
POST /me/mfa/setup → {otpauth_url, secret} · POST /me/mfa/enable {code} → {backup_codes[]}
POST /me/devices             {platform, push_token, critical_allowed}
POST /me/pairing-code        → {qr_payload}   // QR для входа в мобильное приложение
```

## Компания и команда
```
POST /orgs {name, region, timezone, environments[]}   GET/PATCH /orgs/{org}
GET /orgs/{org}/members · PATCH/DELETE .../members/{user}
POST /orgs/{org}/invites {email, role, env_scope?} · POST /invites/{token}/accept {name, password}
GET/POST/DELETE /orgs/{org}/api-tokens
GET /orgs/{org}/audit?actor=&object=&env=&from=&to=&format=csv
GET /orgs/{org}/export     → zip JSON
```

## Окружения, сервисы, проверки
```
GET/POST /environments
POST /environments/{id}/copy {name, key, rewrite:{from:"{service}.padelapp.club", to:"stage.{service}.padelapp.club"}, copy:{checks,rules,secrets,oncall}}
     → dry_run=true возвращает превью адресов с флагом matched
GET/POST /services · GET/PATCH/DELETE /services/{id}
PUT  /services/{id}/envs/{env} {base_url, enabled}
PUT  /services/{id}/deps [{depends_on_id}]
GET  /services/graph?env=     → {nodes, edges[{from,to,source}]}
GET/POST /services/{id}/checks · PATCH/DELETE /checks/{id}
POST /checks/test {kind, config, env_id, run_from} → {ok, status, latency_ms, phases:{dns,tcp,tls,ttfb}, body_preview, assertions[{name,ok}]}
GET  /checks/{id}/results?env=&from=&to=&step=1m|1h|1d
GET/POST/PATCH/DELETE /secrets   (значение только на запись)
GET  /agents · POST /agents → {token, install:{docker,helm,binary}} · DELETE /agents/{id}
POST /heartbeat/{token}[/start|/finish|/fail]    // без авторизации, по секретному токену
```

## Инциденты
```
GET  /incidents?status=&env=&service=&assignee=&from=
GET  /incidents/{id}  → инцидент + events + alerts + ai_summary
POST /incidents/{id}/ack        {source:'web'|'ios'|'android'|'telegram'}
POST /incidents/{id}/escalate
POST /incidents/{id}/snooze     {minutes}
POST /incidents/{id}/notes      {text}
POST /incidents/{id}/resolve
POST /incidents/{id}/status-page {state, message}
POST /incidents (ручное создание)
GET/PUT /incidents/{id}/postmortem · POST .../postmortem/draft (ИИ)
GET  /analytics?period=30d → {count, mtta, mttr, suppressed, noisy_checks[], oncall_load[]}
GET/POST /maintenance
```

## Дежурства, правила, уведомления
```
GET/POST /schedules · GET /schedules/{id}/timeline?from=&to= → итоговые отрезки по слоям
POST /schedules/{id}/overrides {user_id, starts_at, ends_at}
POST /schedules/{id}/swap-requests {to_user_id, starts_at, ends_at} · POST /swap-requests/{id}/accept
GET/POST/PATCH /escalation-policies · POST /escalation-policies/{id}/simulate → [{at, targets}]
GET/PUT /alert-rules         (пороги, флаппинг, кулдауны, жизненный цикл; per env override)
GET/POST/PATCH /channels · POST /channels/{id}/test
GET/PUT /routes              матрица event × channel
GET/PUT /templates/{event}/{channel}
GET/PUT /me/notification-rules
GET/PUT /digest              {enabled, time, timezone, sections[]}
GET/POST/PATCH /slos · GET /slos/{id}/budget → {target, budget_min, used_min, left_pct, burn_rate_1h, burn_rate_6h}
POST /deploys {service, env, version, deployed_by}    // CI-токен со scope deploys:write
GET/POST/PATCH /status-pages · POST /status-pages/{id}/verify-domain
POST /imports/{grafana|uptime-kuma|prometheus|pagerduty} {url?, token?, file?} → {found[], mapped[], skipped[]}  (dry-run, затем /apply)
```

## Публичный API статуса (без токена, CDN 30 с)
```
GET /public/v1/{page}/status       → {state, incidents[], maintenance[]}
GET /public/v1/{page}/components   → [{name, state, uptime_90d, days[90]}]
GET /public/v1/{page}/incidents
GET /public/v1/{page}/badge.svg
POST /public/v1/{page}/subscribe   {type, value, component_ids}   (double opt-in)
```

## WebSocket `wss://dozor.dev/ws` (подписка на org + env)
События: `check.result`, `service.state`, `incident.opened|updated|acked|escalated|resolved`, `incident.event`, `agent.status`, `schedule.changed`. Клиент на событие инвалидирует соответствующий запрос.

## Протокол агента
Агент сам открывает WSS `wss://dozor.dev/agent` с `Authorization: Bearer dz_agent_…` (входящих портов нет).
- сервер → агент: `config.sync {checks[], secrets_needed[]}` (только проверки и секреты этого агента), `check.run_now {check_id}`
- агент → сервер: `hello {version, hostname, networks[]}`, `result {check_id, env_id, ok, latency_ms, error, payload}`, `discover.result [{kind, host, port}]`, `heartbeat` каждые 15 с
- агент пропал > 60 с → инцидент «агент недоступен», его проверки получают состояние `no_data` (не алертят)
- автообновление: `update.available {version, url, sha256}`

## Push
- iOS: APNs, `interruption-level: critical` (entitlement Critical Alerts), категория с действиями `ACK`, `ESCALATE`, `SNOOZE`; Live Activity с `escalate_at`.
- Android: FCM data-сообщения, канал `critical` с `setBypassDnd(true)` и full-screen intent; действия в уведомлении.
- Действия из уведомления вызывают `POST /incidents/{id}/ack` с одноразовым токеном из payload (работает без открытия приложения).
- Telegram: inline-кнопки «Беру» / «Открыть», callback → тот же ack.
