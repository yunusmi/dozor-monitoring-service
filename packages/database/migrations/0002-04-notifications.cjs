'use strict';
// Notifications: channels of a company and the route matrix, personal contacts, rules and devices, message templates, and the outbox.
const { NOW, TIME, USER, ORG, label, migration, policy, rls, tenantPolicy } = require('../config/migration.cjs');

const orgId = (table) => `org_id uuid NOT NULL CONSTRAINT ${table}_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE`;
const userId = (table) => `user_id uuid NOT NULL CONSTRAINT ${table}_user_fkey REFERENCES public.users (id) ON DELETE CASCADE`;
const pkey = (table) => `CONSTRAINT ${table}_pkey PRIMARY KEY (org_id, id)`;
const json = (column, type, max) => `jsonb_typeof(${column}) = '${type}' AND octet_length(${column}::text) <= ${max}`;
const EVENTS = "'warning', 'critical', 'escalation', 'recovery', 'digest'";
const CHANNEL_TYPES = "'telegram', 'email', 'webhook', 'push'";
/**
 * A key at any depth whose name speaks of a secret holds a reference, never a value: either the reference object itself,
 * `{"secret": "<name>"}` and nothing else, or the `secret` string inside one. A `secret` key at the top level is refused apart.
 * A second line behind the contracts (SecretRef), which are the real guard: a value under an innocent key passes here.
 */
const SECRET_KEYS = 'secret|token|password|hmac|api_?key|authorization';
const SECRET_VALUE =
  `$.** ? (@.type() == "object").keyvalue() ? (@.key like_regex "${SECRET_KEYS}" flag "i" && !(` +
  '(@.key == "secret" && @.value.type() == "string") || ' +
  '(@.value.type() == "object" && @.value.secret.type() == "string" && !exists(@.value.keyvalue() ? (@.key != "secret")))))';
/** Rows of an account: the account itself, and every company the person is a member of reads them (the notifier works per company). */
const accountPolicies = (table) =>
  `${rls(table)}
   ${policy(table, 'self', 'ALL', `user_id = ${USER}`, `user_id = ${USER}`)}
   ${policy(table, 'member_read', 'SELECT', `EXISTS (SELECT 1 FROM public.memberships m WHERE m.user_id = ${table}.user_id AND m.org_id = ${ORG})`)}`;

module.exports = migration(__filename, {
  up: [
    // A secret of a channel (bot token, HMAC key) is a reference to `secrets`, never a value (SECRET_VALUE above).
    `CREATE TABLE public.notification_channels (
       ${orgId('notification_channels')},
       id uuid NOT NULL,
       type text NOT NULL CONSTRAINT notification_channels_type_check CHECK (type IN (${CHANNEL_TYPES})),
       name text NOT NULL CONSTRAINT notification_channels_name_check CHECK (${label('name', 120)}),
       config jsonb NOT NULL CONSTRAINT notification_channels_config_check
         CHECK (${json('config', 'object', 65536)} AND NOT config ? 'secret' AND NOT config @? '${SECRET_VALUE}'),
       enabled boolean NOT NULL DEFAULT true,
       created_at ${NOW},
       updated_at ${NOW},
       ${pkey('notification_channels')}
     );
     CREATE TRIGGER notification_channels_touch BEFORE UPDATE ON public.notification_channels
       FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('notification_channels')}
     ${tenantPolicy('notification_channels')}
     GRANT SELECT, INSERT (org_id, id, type, name, config, enabled), UPDATE (name, config, enabled), DELETE
       ON public.notification_channels TO dozor_app;`,

    `CREATE TABLE public.routes (
       ${orgId('routes')},
       event text NOT NULL CONSTRAINT routes_event_check CHECK (event IN (${EVENTS})),
       channel_id uuid NOT NULL,
       CONSTRAINT routes_pkey PRIMARY KEY (org_id, event, channel_id),
       CONSTRAINT routes_channel_fkey FOREIGN KEY (org_id, channel_id) REFERENCES public.notification_channels (org_id, id) ON DELETE CASCADE
     );
     CREATE INDEX routes_channel_idx ON public.routes (org_id, channel_id);
     ${rls('routes')}
     ${tenantPolicy('routes')}
     GRANT SELECT, INSERT, DELETE ON public.routes TO dozor_app;`,

    `CREATE TABLE public.message_templates (
       ${orgId('message_templates')},
       event text NOT NULL CONSTRAINT message_templates_event_check CHECK (event IN (${EVENTS})),
       channel text NOT NULL CONSTRAINT message_templates_channel_check CHECK (channel IN (${CHANNEL_TYPES})),
       body text NOT NULL CONSTRAINT message_templates_body_check CHECK (${label('body', 4000)}),
       updated_at ${NOW},
       CONSTRAINT message_templates_pkey PRIMARY KEY (org_id, event, channel)
     );
     CREATE TRIGGER message_templates_touch BEFORE UPDATE ON public.message_templates FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('message_templates')}
     ${tenantPolicy('message_templates')}
     GRANT SELECT, INSERT (org_id, event, channel, body), UPDATE (body), DELETE ON public.message_templates TO dozor_app;`,

    `CREATE TABLE public.user_contacts (
       ${userId('user_contacts')},
       id uuid NOT NULL,
       type text NOT NULL CONSTRAINT user_contacts_type_check CHECK (type IN ('push', 'telegram', 'email')),
       value text NOT NULL CONSTRAINT user_contacts_value_check CHECK (${label('value', 320)}),
       verified_at ${TIME},
       created_at ${NOW},
       CONSTRAINT user_contacts_pkey PRIMARY KEY (user_id, id),
       CONSTRAINT user_contacts_value_key UNIQUE (user_id, type, value)
     );
     ${accountPolicies('user_contacts')}
     GRANT SELECT, INSERT (user_id, id, type, value, verified_at), UPDATE (value, verified_at), DELETE ON public.user_contacts TO dozor_app;`,

    // The push token is the address of a device at Apple or Google: useless without the keys of the push service (an exemption from the
    // rule "tokens only as hashes", see notSecret of the area). It is never sent back by the API.
    `CREATE TABLE public.devices (
       ${userId('devices')},
       id uuid NOT NULL,
       platform text NOT NULL CONSTRAINT devices_platform_check CHECK (platform IN ('ios', 'android', 'web')),
       push_token text NOT NULL CONSTRAINT devices_push_token_check CHECK (length(push_token) BETWEEN 1 AND 4096),
       critical_allowed boolean NOT NULL,
       last_seen_at ${NOW},
       created_at ${NOW},
       CONSTRAINT devices_pkey PRIMARY KEY (user_id, id),
       CONSTRAINT devices_push_token_key UNIQUE (user_id, push_token)
     );
     ${accountPolicies('devices')}
     GRANT SELECT, INSERT (user_id, id, platform, push_token, critical_allowed), UPDATE (push_token, critical_allowed, last_seen_at), DELETE
       ON public.devices TO dozor_app;`,

    // The rules of a member in one company (the notifier reads those of every member, so the row belongs to the company).
    `CREATE TABLE public.user_rules (
       ${orgId('user_rules')},
       user_id uuid NOT NULL,
       severity text NOT NULL CONSTRAINT user_rules_severity_check CHECK (severity IN ('warning', 'critical')),
       steps jsonb NOT NULL CONSTRAINT user_rules_steps_check CHECK (${json('steps', 'array', 65536)} AND jsonb_array_length(steps) BETWEEN 1 AND 100),
       quiet_hours jsonb CONSTRAINT user_rules_quiet_hours_check CHECK (${json('quiet_hours', 'object', 4096)}),
       only_on_shift boolean NOT NULL DEFAULT false,
       updated_at ${NOW},
       CONSTRAINT user_rules_pkey PRIMARY KEY (org_id, user_id, severity),
       CONSTRAINT user_rules_member_fkey FOREIGN KEY (org_id, user_id) REFERENCES public.memberships (org_id, user_id) ON DELETE CASCADE
     );
     CREATE TRIGGER user_rules_touch BEFORE UPDATE ON public.user_rules FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('user_rules')}
     ${tenantPolicy('user_rules')}
     GRANT SELECT, INSERT (org_id, user_id, severity, steps, quiet_hours, only_on_shift), UPDATE (steps, quiet_hours, only_on_shift), DELETE
       ON public.user_rules TO dozor_app;`,

    // Written in the transaction of the change that causes the message. next_retry_at is NULL in a new row: the app cannot write it, only
    // the relay (dozor_system) moves the delivery state. due_at NULL is "due at creation" (core/notify outbox).
    `CREATE TABLE public.outbox (
       ${orgId('outbox')},
       id bigserial NOT NULL,
       kind text NOT NULL CONSTRAINT outbox_kind_check CHECK (kind IN ('notify', 'webhook', 'status_email')),
       payload jsonb NOT NULL CONSTRAINT outbox_payload_check CHECK (${json('payload', 'object', 1048576)}),
       status text NOT NULL DEFAULT 'pending' CONSTRAINT outbox_status_check CHECK (status IN ('pending', 'sent', 'failed', 'expired')),
       attempts integer NOT NULL DEFAULT 0 CONSTRAINT outbox_attempts_check CHECK (attempts >= 0),
       max_attempts integer NOT NULL DEFAULT 5 CONSTRAINT outbox_max_attempts_check CHECK (max_attempts BETWEEN 1 AND 100),
       created_at ${NOW},
       due_at ${TIME},
       next_retry_at ${TIME},
       last_attempt_at ${TIME},
       retry_delay_ms bigint CONSTRAINT outbox_retry_delay_check CHECK (retry_delay_ms >= 0),
       ${pkey('outbox')}
     );
     CREATE INDEX outbox_pending_idx ON public.outbox (coalesce(next_retry_at, due_at, created_at)) WHERE status = 'pending';
     ${rls('outbox')}
     ${tenantPolicy('outbox')}
     GRANT SELECT, INSERT (org_id, kind, payload, max_attempts, due_at) ON public.outbox TO dozor_app;
     GRANT USAGE ON SEQUENCE public.outbox_id_seq TO dozor_app;
     GRANT SELECT, UPDATE (status, attempts, next_retry_at, last_attempt_at, retry_delay_ms) ON public.outbox TO dozor_system;`,
  ],
  down: [
    `DROP TABLE public.outbox, public.user_rules, public.devices, public.user_contacts, public.message_templates, public.routes,
       public.notification_channels;`,
  ],
});
