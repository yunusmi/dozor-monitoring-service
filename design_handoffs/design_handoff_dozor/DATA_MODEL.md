# Dozor — модель данных (PostgreSQL 16 + TimescaleDB)

Все таблицы, кроме глобальных (`users`, `sessions`), содержат `org_id` и защищены Row Level Security:
`CREATE POLICY org_isolation ON <t> USING (org_id = current_setting('app.org_id')::uuid);`
Первичные ключи — `uuid` (v7), время — `timestamptz`. Секреты шифруются на уровне приложения (AES-256-GCM, ключ из `ENCRYPTION_KEY`).

## Компании и доступ
```sql
users(id, email citext unique, name, password_hash, totp_secret_enc, locale, timezone, created_at)
sessions(id, user_id, device, ip, user_agent, last_seen_at, revoked_at)
orgs(id, name, slug unique, region text check (region in ('ru','eu')), timezone, ai_enabled bool default true, created_at)
memberships(org_id, user_id, role text check (role in ('owner','admin','engineer','viewer')), env_scope uuid[] null, teams text[], primary key(org_id,user_id))
invites(id, org_id, email, role, invited_by, token_hash, expires_at, accepted_at)
api_tokens(id, org_id, name, token_hash, scopes text[], env_scope uuid[], expires_at, last_used_at, created_by)
audit_log(id, org_id, actor_type ('user','token','system'), actor_id, action, object_type, object_id, diff jsonb, source ('web','ios','android','api'), at)
```

## Окружения, сервисы, проверки
```sql
environments(id, org_id, name, key, oncall_enabled bool, copied_from uuid null, created_at, unique(org_id,key))

services(id, org_id, name, type text check (type in ('http','postgres','redis','rabbitmq','kafka','server','cron','k8s')),
         owner_team, managed_by text null /* 'terraform' */, created_at, unique(org_id,name))
service_envs(service_id, env_id, base_url text, enabled bool default true, primary key(service_id,env_id))
service_deps(org_id, service_id, depends_on_id, source text check (source in ('manual','traffic')), primary key(service_id,depends_on_id))

checks(id, org_id, service_id, kind text /* http,ssl,dns,tcp,postgres,redis,rabbitmq,kafka,k8s,node,heartbeat */,
       config jsonb,            -- см. ниже
       interval_s int default 30, timeout_ms int default 5000,
       severity text check (severity in ('warning','critical')) default 'critical',
       run_from text[]          -- {'fra','hel','msk'} или {'agent:<id>'}
       , env_ids uuid[] null,   -- null = все окружения сервиса
       flap_n int default 2, flap_m int default 3, min_locations int default 2,
       created_at, updated_at)

secrets(id, org_id, name, type ('password','login','token','ca_cert'), used_by uuid[], updated_at, unique(org_id,name))
secret_values(secret_id, env_id null, value_enc bytea, primary key(secret_id, env_id))

agents(id, org_id, name, token_hash, version, env_ids uuid[], last_seen_at, ip, status ('online','offline'))
```

**`checks.config` по типам**
- `http`: `{method, path, headers:[{k,v|secret}], expect:{status, json_path?, equals?, gte?, lte?, max_ms?}}` — полный URL = `service_envs.base_url + path`
- `ssl`: `{host, port:443, warn_days:14, crit_days:3}` (создаётся автоматически из домена base_url)
- `postgres`: `{host, port, db, user, password:{secret}, ssl, reject_unauthorized, ca:{secret}}` → `SELECT 1`
- `redis`: `{host, port, password:{secret}, tls, ca:{secret}, min_hit_rate, max_mem_pct}` → `PING` + `INFO`
- `rabbitmq`: `{mgmt_url, auth:{secret}, vhost, queues:'*', max_ready:1000, no_consumers_s:120}`
- `kafka`: `{brokers[], sasl, auth:{secret}, groups:'events-*', max_lag:5000}`
- `k8s`: `{namespace, selector, max_restarts_10m:3}`
- `dns`: `{name, type:'A', resolver, expect_cidr?, max_ms}`; `tcp`: `{host, port, banner?}`
- `node`: `{url /* node-exporter */, disk:[80,95], mem:[85,95], cpu:[90,98]}`
- `heartbeat`: `{token, cron:'0 2 * * *', tz, grace_min:15}`

## Результаты (TimescaleDB)
```sql
check_results(time timestamptz, org_id, check_id, env_id, location text, ok bool, latency_ms int, status int null, error text null, payload jsonb null)
SELECT create_hypertable('check_results','time');
-- continuous aggregates: check_results_1m, check_results_1h, uptime_daily (для полос 90 дней и SLO)
-- retention: сырые 30 дней, агрегаты 400 дней (настраивается в орг-настройках)
```

## Инциденты
```sql
incidents(id, org_id, number int /* INC-147 */, env_id, root_check_id, root_service_id,
          severity, status text check (status in ('triggered','acknowledged','resolved')),
          title, started_at, acked_at, acked_by, resolved_at, escalated bool default false,
          last_notified_at, policy_id, escalate_at timestamptz null, ai_summary jsonb null,
          unique(org_id, number))
CREATE UNIQUE INDEX one_open_per_check ON incidents(org_id, root_check_id, env_id) WHERE status <> 'resolved';

incident_alerts(incident_id, check_id, first_at, last_at, count)   -- сгруппированные алерты
incident_events(id, incident_id, at, type /* opened,notified,acked,escalated,note,status_page,resolved,grouped */, actor_id, data jsonb)
postmortems(id, incident_id, status ('draft','review','published'), body jsonb, tasks jsonb, updated_at)
maintenance_windows(id, org_id, title, starts_at, ends_at, service_ids uuid[], message, suppress_alerts bool, repeat text null)
```

## Дежурства и уведомления
```sql
schedules(id, org_id, name, team, timezone, handoff_dow int, handoff_time time)
schedule_layers(id, schedule_id, kind ('primary','secondary'), rotation_days int, members uuid[] /* по порядку */, offset_days int, restrictions jsonb)
schedule_overrides(id, schedule_id, user_id, starts_at, ends_at, created_by)
escalation_policies(id, org_id, name, repeat_times int default 0)
policy_steps(id, policy_id, position int, delay_min int, targets jsonb /* [{type:'schedule',id,layer},{type:'user',id},{type:'channel',id}] */)
policy_bindings(policy_id, service_id null, check_kind null, severity null)

notification_channels(id, org_id, type ('telegram','email','webhook','push'), name, config jsonb /* chat_id, topic_id, url, hmac_secret */, enabled)
routes(org_id, event ('warning','critical','escalation','recovery','digest'), channel_id, primary key(org_id,event,channel_id))
user_contacts(user_id, type ('push','telegram','email'), value, verified_at)
user_rules(user_id, org_id, severity, steps jsonb /* [{channel, delay_s}] */, quiet_hours jsonb, only_on_shift bool)
devices(id, user_id, platform ('ios','android','web'), push_token, critical_allowed bool, last_seen_at)
message_templates(org_id, event, channel, body text)

outbox(id bigserial, org_id, kind ('notify','webhook','status_email'), payload jsonb, status ('pending','sent','failed','expired'),
       attempts int default 0, max_attempts int default 5, next_retry_at, created_at)
-- backoff: 30s·2^(attempt-1); сообщения старше 60 мин → expired без отправки (как telegram_queue в исходном сервисе)
```

## Статус-страницы, SLO, деплои
```sql
status_pages(id, org_id, name, slug, custom_domain, domain_verified_at, options jsonb)
status_components(id, page_id, name, position, service_ids uuid[])
status_updates(id, page_id, incident_id null, state ('investigating','identified','monitoring','resolved','maintenance'), message, at)
subscribers(id, page_id, type ('email','telegram','webhook','rss'), value, component_ids uuid[], confirmed_at, unsubscribed_at)

slos(id, org_id, name, service_ids uuid[], sli jsonb /* {kind:'availability'|'latency', check_ids, route?, threshold_ms?} */, target numeric(5,3), window_days int default 30)
deploys(id, org_id, env_id, service_id, version, deployed_by, source ('ci','manual'), at)
```

## Соответствие исходному monitoring-service
| Было (.env / таблица) | Стало |
|---|---|
| `MONITORED_SERVICES` (JSON на окружение) | `services` + `service_envs.base_url` + `checks(kind='http')` |
| `SSL_MONITOR_DOMAINS`, `SSL_*_DAYS` | `checks(kind='ssl')`, пороги в config |
| `DB_*`, `REDIS_*`, `RABBITMQ_*`, `DB_CA_FILE` | `checks` + `secrets` |
| `NODE_EXPORTER_SERVERS`, `*_THRESHOLD_PERCENT` | `checks(kind='node')` |
| `TELEGRAM_*` | `notification_channels`, `routes`, `user_contacts` |
| `ALERT_COOLDOWN_*`, `ALERT_ESCALATION_MINUTES` | `checks` (flap) + `escalation_policies` |
| `ALERT_RETENTION_DAYS`, `ALERT_MAX_OPEN_DAYS` | орг-настройки хранения, джоба janitor |
| `alert_logs` | `incidents` + `incident_events` |
| `telegram_queue` | `outbox` |
| `POST /deploy-annotation` | `POST /api/v1/deploys` → `deploys` |
| 3 инстанса prod/dev/stage | одна org, три `environments` |
