'use strict';
// Alert rules and the daily digest of a company (T-310, the tables of apps/api/src/modules/alerting/README.md "T-310"; API T-061).
// - alert_rules: the company defaults, one document of the contracts `alerting` rules per company.
// - alert_rule_overrides: the rules of one environment; the environment takes its override along.
// - digest_settings: one row per company; enabled_at is when the digest was last switched on (core digestDue counts the slots after it),
//   NULL exactly while it is off (digest_settings_enabled_check).
// The API writes all three in the scope of the company (INSERT ... ON CONFLICT DO UPDATE); the incident engine reads the rules there too.
// Nothing reads them across companies yet: a digest sweep that lists companies needs a grant for dozor_system of its own (later task).
const { NOW, idList, migration, rls, tenantPolicy } = require('../config/migration.cjs');

const orgId = (t) => `org_id uuid NOT NULL CONSTRAINT ${t}_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE`;
const doc = (c, t) => `CONSTRAINT ${t}_${c}_check CHECK (jsonb_typeof(${c}) = 'object' AND octet_length(${c}::text) <= 65536)`;
// A section name of the contract (`text(50, 1)`): 1 to 50 characters, at most 20 of them, no NULL, one dimension.
const SECTIONS = `'$[*] ? (!(@ like_regex "^.{1,50}$" flag "s"))'`;

module.exports = migration(__filename, {
  up: [
    `CREATE TABLE public.alert_rules (
       ${orgId('alert_rules')}, defaults jsonb NOT NULL ${doc('defaults', 'alert_rules')}, updated_at ${NOW},
       CONSTRAINT alert_rules_pkey PRIMARY KEY (org_id));
     CREATE TRIGGER alert_rules_touch BEFORE UPDATE ON public.alert_rules FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('alert_rules')} ${tenantPolicy('alert_rules')}
     GRANT SELECT, INSERT (org_id, defaults), UPDATE (defaults) ON public.alert_rules TO dozor_app;`,
    `CREATE TABLE public.alert_rule_overrides (
       ${orgId('alert_rule_overrides')}, env_id uuid NOT NULL, rules jsonb NOT NULL ${doc('rules', 'alert_rule_overrides')}, updated_at ${NOW},
       CONSTRAINT alert_rule_overrides_pkey PRIMARY KEY (org_id, env_id),
       CONSTRAINT alert_rule_overrides_env_fkey FOREIGN KEY (org_id, env_id) REFERENCES public.environments (org_id, id) ON DELETE CASCADE);
     CREATE TRIGGER alert_rule_overrides_touch BEFORE UPDATE ON public.alert_rule_overrides FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('alert_rule_overrides')} ${tenantPolicy('alert_rule_overrides')}
     GRANT SELECT, INSERT (org_id, env_id, rules), UPDATE (rules), DELETE ON public.alert_rule_overrides TO dozor_app;`,
    `CREATE TABLE public.digest_settings (
       ${orgId('digest_settings')}, enabled boolean NOT NULL,
       send_time text NOT NULL CONSTRAINT digest_settings_time_check CHECK (send_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
       timezone text NOT NULL CONSTRAINT digest_settings_timezone_check CHECK (length(timezone) BETWEEN 1 AND 64),
       sections text[] NOT NULL CONSTRAINT digest_settings_sections_check
         CHECK (${idList('sections', 20)} AND NOT jsonb_path_exists(to_jsonb(sections), ${SECTIONS})),
       enabled_at timestamptz(3), updated_at ${NOW},
       CONSTRAINT digest_settings_pkey PRIMARY KEY (org_id),
       CONSTRAINT digest_settings_enabled_check CHECK (enabled = (enabled_at IS NOT NULL)));
     CREATE TRIGGER digest_settings_touch BEFORE UPDATE ON public.digest_settings FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('digest_settings')} ${tenantPolicy('digest_settings')}
     GRANT SELECT, INSERT (org_id, enabled, send_time, timezone, sections, enabled_at), UPDATE (enabled, send_time, timezone, sections, enabled_at)
       ON public.digest_settings TO dozor_app;`,
  ],
  down: ['DROP TABLE public.digest_settings, public.alert_rule_overrides, public.alert_rules;'],
});
