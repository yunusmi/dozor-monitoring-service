// What the catalog and the migrations looked like when they were reviewed (config/record.mjs). Compared, never computed.
import type { Recorded } from '../../client/area.ts';

export const recorded: Recorded = {
  "policies": {
    "abuse_flags.operator_clear": {
      "using": "((( SELECT (NULLIF(current_setting('app.operator_id'::text, true), ''::text))::uuid AS \"nullif\") IS NOT NULL) AND ((cleared_by IS NULL) OR (cleared_by = ( SELECT (NULLIF(current_setting('app.operator_id'::text, true), ''::text))::uuid AS \"nullif\"))))",
      "check": "((( SELECT (NULLIF(current_setting('app.operator_id'::text, true), ''::text))::uuid AS \"nullif\") IS NOT NULL) AND ((cleared_by IS NULL) OR (cleared_by = ( SELECT (NULLIF(current_setting('app.operator_id'::text, true), ''::text))::uuid AS \"nullif\"))))"
    },
    "abuse_flags.operator_flag": {
      "using": null,
      "check": "((( SELECT (NULLIF(current_setting('app.operator_id'::text, true), ''::text))::uuid AS \"nullif\") IS NOT NULL) AND (cleared_by IS NULL))"
    },
    "abuse_flags.operator_read": {
      "using": "(( SELECT (NULLIF(current_setting('app.operator_id'::text, true), ''::text))::uuid AS \"nullif\") IS NOT NULL)",
      "check": null
    },
    "agents.stats_read": {
      "using": "true",
      "check": null
    },
    "audit_log.stats_read": {
      "using": "true",
      "check": null
    },
    "check_due.stats_read": {
      "using": "true",
      "check": null
    },
    "checks.stats_read": {
      "using": "true",
      "check": null
    },
    "incident_alerts.stats_read": {
      "using": "true",
      "check": null
    },
    "incidents.stats_read": {
      "using": "true",
      "check": null
    },
    "memberships.stats_read": {
      "using": "true",
      "check": null
    },
    "operator_audit_log.operator_append": {
      "using": null,
      "check": "(operator_id = ( SELECT (NULLIF(current_setting('app.operator_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "operator_audit_log.operator_read": {
      "using": "(( SELECT (NULLIF(current_setting('app.operator_id'::text, true), ''::text))::uuid AS \"nullif\") IS NOT NULL)",
      "check": null
    },
    "operators.lookup_hash": {
      "using": "(credential_hash = ( SELECT decode(NULLIF(current_setting('app.lookup_hash'::text, true), ''::text), 'hex'::text) AS decode))",
      "check": null
    },
    "operators.operator_issue": {
      "using": null,
      "check": "(( SELECT (NULLIF(current_setting('app.operator_id'::text, true), ''::text))::uuid AS \"nullif\") IS NOT NULL)"
    },
    "operators.operator_read": {
      "using": "(( SELECT (NULLIF(current_setting('app.operator_id'::text, true), ''::text))::uuid AS \"nullif\") IS NOT NULL)",
      "check": null
    },
    "operators.operator_update": {
      "using": "(( SELECT (NULLIF(current_setting('app.operator_id'::text, true), ''::text))::uuid AS \"nullif\") IS NOT NULL)",
      "check": "(( SELECT (NULLIF(current_setting('app.operator_id'::text, true), ''::text))::uuid AS \"nullif\") IS NOT NULL)"
    },
    "org_signups.stats_read": {
      "using": "true",
      "check": null
    },
    "org_signups.tenant_append": {
      "using": null,
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "orgs.stats_read": {
      "using": "true",
      "check": null
    },
    "outbox.stats_read": {
      "using": "true",
      "check": null
    },
    "service_envs.stats_read": {
      "using": "true",
      "check": null
    },
    "sessions.stats_read": {
      "using": "true",
      "check": null
    }
  },
  "functions": {
    "public.operator_audit_append_only()": "c8e22d135351fe7b9b51889a8f2c177f0704284aa97d63d3cf2640bf579a67a8",
    "public.org_signups_delete_expired_only()": "ca175bd12dac0410f2f66996711d8e56d45c4c1305959439d458eecdf3981e01",
    "public.stats_check_load()": "59992531e537ee9e02eaadd3a083a72b378d332edac3710f56c579e1d6f4de39",
    "public.stats_companies(p_region text, p_since timestamp with time zone, p_after uuid, p_limit integer)": "507a5ad3747a90164b59089ac8a2402945ad4ebbb58a2f2e87e11995e8856a89",
    "public.stats_deliveries(p_since timestamp with time zone)": "5cb42f171abede1399eca69fd115c0b60066e93f6a9839fc880dc3ce2ec37c49",
    "public.stats_health(p_late_before timestamp with time zone)": "2085270cc3bb6e2ca87fa5bc82ec5aeb97ebf375fa4a63ee2935528bfd9e4272",
    "public.stats_outbox(p_late_before timestamp with time zone)": "a7d74ad016c23e6ce3fe95bc59662ada675efbfc3315d4689e18c2543f048fcf",
    "public.stats_signup_signals(p_since timestamp with time zone, p_first_window interval, p_after uuid, p_limit integer)": "cd1faf2c98bcd3369c9c4ddf703cd231359698b9b681f10a36927bbd785368d9",
    "public.stats_totals(p_new_since timestamp with time zone, p_active_since timestamp with time zone)": "c6e1d2785f82922be1d04f2b8dc04ee09f09c7115b7a5a03b3dc43c43cda1ea5"
  },
  "triggers": {
    "operator_audit_log.operator_audit_log_append_only": "CREATE TRIGGER operator_audit_log_append_only BEFORE DELETE OR UPDATE ON public.operator_audit_log FOR EACH ROW EXECUTE FUNCTION operator_audit_append_only()",
    "operator_audit_log.operator_audit_log_no_truncate": "CREATE TRIGGER operator_audit_log_no_truncate BEFORE TRUNCATE ON public.operator_audit_log FOR EACH STATEMENT EXECUTE FUNCTION operator_audit_append_only()",
    "org_signups.org_signups_delete_expired_only": "CREATE TRIGGER org_signups_delete_expired_only BEFORE DELETE ON public.org_signups FOR EACH ROW WHEN ((old.created_at >= (now() - '90 days'::interval))) EXECUTE FUNCTION org_signups_delete_expired_only()"
  },
  "views": {}
};

export const migrations: Readonly<Record<string, string>> = {
  "0004-24-operator-tables.cjs": "2d5d4f908512f4fef75a494e0623352854bd9df651be38ebd5b959c2f34eee37",
  "0004-25-operator-stats.cjs": "db2a6a2910a458179f650ee7c298af67c6d3a2e03314d3e65a3cba5c984e6d61"
};
