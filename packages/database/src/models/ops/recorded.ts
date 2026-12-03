// What the catalog and the migrations looked like when they were reviewed (config/record.mjs). Compared, never computed.
import type { Recorded } from '../../client/area.ts';

export const recorded: Recorded = {
  "policies": {
    "ack_tokens.lookup_hash": {
      "using": "(token_hash = ( SELECT decode(NULLIF(current_setting('app.lookup_hash'::text, true), ''::text), 'hex'::text) AS decode))",
      "check": null
    },
    "ack_tokens.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "check_due.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "check_rounds.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "deploys.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "devices.member_read": {
      "using": "(EXISTS ( SELECT 1\n   FROM memberships m\n  WHERE ((m.user_id = devices.user_id) AND (m.org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\")))))",
      "check": null
    },
    "devices.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "escalation_policies.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "heartbeat_runs.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "incident_alerts.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "incident_events.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "incidents.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "maintenance_windows.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "message_templates.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "notification_channels.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "outbox.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "policy_bindings.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "policy_steps.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "postmortems.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "round_cursors.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "routes.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "schedule_layers.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "schedule_overrides.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "schedules.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "slos.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "status_components.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "status_pages.lookup_public": {
      "using": "((slug = ( SELECT NULLIF(current_setting('app.lookup_public'::text, true), ''::text) AS \"nullif\")) OR ((custom_domain = ( SELECT NULLIF(current_setting('app.lookup_public'::text, true), ''::text) AS \"nullif\")) AND (domain_verified_at IS NOT NULL)))",
      "check": null
    },
    "status_pages.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "status_updates.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "subscribers.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "swap_requests.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "user_contacts.member_read": {
      "using": "(EXISTS ( SELECT 1\n   FROM memberships m\n  WHERE ((m.user_id = user_contacts.user_id) AND (m.org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\")))))",
      "check": null
    },
    "user_contacts.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "user_rules.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    }
  },
  "functions": {
    "public.check_layer_members()": "b925203d1ce6a99dbfb683c4808541ce4d940d1ea6ca2ee14bf9cc10b5eaf24b",
    "public.check_service_ids()": "69c090ec3863483d8b7492b61ce69ab598867fe2816328e499b7e132b8026212",
    "public.check_subscriber_components()": "026fc759f2d0ce96368c0ff7c970fde58b50911e795d5bc15b820d2d08d2b9a8"
  },
  "triggers": {
    "check_results.ts_cagg_invalidation_trigger": "CREATE TRIGGER ts_cagg_invalidation_trigger AFTER INSERT OR DELETE OR UPDATE ON public.check_results FOR EACH ROW EXECUTE FUNCTION _timescaledb_functions.continuous_agg_invalidation_trigger(N)",
    "check_results.ts_insert_blocker": "CREATE TRIGGER ts_insert_blocker BEFORE INSERT ON public.check_results FOR EACH ROW EXECUTE FUNCTION _timescaledb_functions.insert_blocker()",
    "escalation_policies.escalation_policies_touch": "CREATE TRIGGER escalation_policies_touch BEFORE UPDATE ON public.escalation_policies FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "maintenance_windows.maintenance_windows_refs": "CREATE TRIGGER maintenance_windows_refs BEFORE INSERT OR UPDATE OF org_id, service_ids ON public.maintenance_windows FOR EACH ROW EXECUTE FUNCTION check_service_ids()",
    "message_templates.message_templates_touch": "CREATE TRIGGER message_templates_touch BEFORE UPDATE ON public.message_templates FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "notification_channels.notification_channels_touch": "CREATE TRIGGER notification_channels_touch BEFORE UPDATE ON public.notification_channels FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "postmortems.postmortems_touch": "CREATE TRIGGER postmortems_touch BEFORE UPDATE ON public.postmortems FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "schedule_layers.schedule_layers_refs": "CREATE TRIGGER schedule_layers_refs BEFORE INSERT OR UPDATE OF org_id, members ON public.schedule_layers FOR EACH ROW EXECUTE FUNCTION check_layer_members()",
    "schedules.schedules_touch": "CREATE TRIGGER schedules_touch BEFORE UPDATE ON public.schedules FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "slos.slos_refs": "CREATE TRIGGER slos_refs BEFORE INSERT OR UPDATE OF org_id, service_ids ON public.slos FOR EACH ROW EXECUTE FUNCTION check_service_ids()",
    "slos.slos_touch": "CREATE TRIGGER slos_touch BEFORE UPDATE ON public.slos FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "status_components.status_components_refs": "CREATE TRIGGER status_components_refs BEFORE INSERT OR UPDATE OF org_id, service_ids ON public.status_components FOR EACH ROW EXECUTE FUNCTION check_service_ids()",
    "status_pages.status_pages_touch": "CREATE TRIGGER status_pages_touch BEFORE UPDATE ON public.status_pages FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "subscribers.subscribers_refs": "CREATE TRIGGER subscribers_refs BEFORE INSERT OR UPDATE OF org_id, page_id, component_ids ON public.subscribers FOR EACH ROW EXECUTE FUNCTION check_subscriber_components()",
    "user_rules.user_rules_touch": "CREATE TRIGGER user_rules_touch BEFORE UPDATE ON public.user_rules FOR EACH ROW EXECUTE FUNCTION touch_updated_at()"
  },
  "views": {
    "check_results_1h": "  SELECT _materialized_hypertable_N.bucket,\n    _materialized_hypertable_N.org_id,\n    _materialized_hypertable_N.check_id,\n    _materialized_hypertable_N.env_id,\n    _materialized_hypertable_N.total,\n    _materialized_hypertable_N.failed,\n    _materialized_hypertable_N.no_data,\n    _materialized_hypertable_N.latency_sum,\n    _materialized_hypertable_N.latency_count,\n    _materialized_hypertable_N.latency_max,\n    _materialized_hypertable_N.latency_histogram\n   FROM _timescaledb_internal._materialized_hypertable_N\n  WHERE (_materialized_hypertable_N.bucket < COALESCE(_timescaledb_functions.to_timestamp(_timescaledb_functions.cagg_watermark(N)), '-infinity'::timestamp with time zone))\nUNION ALL\n SELECT time_bucket('01:00:00'::interval, check_results.\"time\") AS bucket,\n    check_results.org_id,\n    check_results.check_id,\n    check_results.env_id,\n    count(*) AS total,\n    count(*) FILTER (WHERE (check_results.outcome = 'fail'::text)) AS failed,\n    count(*) FILTER (WHERE (check_results.outcome = 'no_data'::text)) AS no_data,\n    sum(check_results.latency_ms) AS latency_sum,\n    count(check_results.latency_ms) AS latency_count,\n    max(check_results.latency_ms) AS latency_max,\n    histogram((check_results.latency_ms)::double precision, (0)::double precision, (10000)::double precision, 100) AS latency_histogram\n   FROM check_results\n  WHERE (check_results.\"time\" >= COALESCE(_timescaledb_functions.to_timestamp(_timescaledb_functions.cagg_watermark(N)), '-infinity'::timestamp with time zone))\n  GROUP BY (time_bucket('01:00:00'::interval, check_results.\"time\")), check_results.org_id, check_results.check_id, check_results.env_id;",
    "check_results_1h_of_org": "{security_barrier=true}  SELECT bucket,\n    org_id,\n    check_id,\n    env_id,\n    total,\n    failed,\n    no_data,\n    latency_sum,\n    latency_count,\n    latency_max,\n    latency_histogram\n   FROM check_results_1h\n  WHERE (org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"));",
    "check_results_1m": "  SELECT _materialized_hypertable_N.bucket,\n    _materialized_hypertable_N.org_id,\n    _materialized_hypertable_N.check_id,\n    _materialized_hypertable_N.env_id,\n    _materialized_hypertable_N.total,\n    _materialized_hypertable_N.failed,\n    _materialized_hypertable_N.no_data,\n    _materialized_hypertable_N.latency_sum,\n    _materialized_hypertable_N.latency_count,\n    _materialized_hypertable_N.latency_max\n   FROM _timescaledb_internal._materialized_hypertable_N\n  WHERE (_materialized_hypertable_N.bucket < COALESCE(_timescaledb_functions.to_timestamp(_timescaledb_functions.cagg_watermark(N)), '-infinity'::timestamp with time zone))\nUNION ALL\n SELECT time_bucket('00:01:00'::interval, check_results.\"time\") AS bucket,\n    check_results.org_id,\n    check_results.check_id,\n    check_results.env_id,\n    count(*) AS total,\n    count(*) FILTER (WHERE (check_results.outcome = 'fail'::text)) AS failed,\n    count(*) FILTER (WHERE (check_results.outcome = 'no_data'::text)) AS no_data,\n    sum(check_results.latency_ms) AS latency_sum,\n    count(check_results.latency_ms) AS latency_count,\n    max(check_results.latency_ms) AS latency_max\n   FROM check_results\n  WHERE (check_results.\"time\" >= COALESCE(_timescaledb_functions.to_timestamp(_timescaledb_functions.cagg_watermark(N)), '-infinity'::timestamp with time zone))\n  GROUP BY (time_bucket('00:01:00'::interval, check_results.\"time\")), check_results.org_id, check_results.check_id, check_results.env_id;",
    "check_results_1m_of_org": "{security_barrier=true}  SELECT bucket,\n    org_id,\n    check_id,\n    env_id,\n    total,\n    failed,\n    no_data,\n    latency_sum,\n    latency_count,\n    latency_max\n   FROM check_results_1m\n  WHERE (org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"));",
    "check_results_of_org": "{security_barrier=true,check_option=cascaded}  SELECT \"time\",\n    org_id,\n    check_id,\n    env_id,\n    location,\n    round_at,\n    outcome,\n    latency_ms,\n    status,\n    error,\n    payload\n   FROM check_results\n  WHERE (org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"));",
    "uptime_daily": "  SELECT _materialized_hypertable_N.bucket,\n    _materialized_hypertable_N.org_id,\n    _materialized_hypertable_N.check_id,\n    _materialized_hypertable_N.env_id,\n    _materialized_hypertable_N.total,\n    _materialized_hypertable_N.failed,\n    _materialized_hypertable_N.no_data,\n    _materialized_hypertable_N.latency_sum,\n    _materialized_hypertable_N.latency_count,\n    _materialized_hypertable_N.latency_max,\n    _materialized_hypertable_N.latency_histogram\n   FROM _timescaledb_internal._materialized_hypertable_N\n  WHERE (_materialized_hypertable_N.bucket < COALESCE(_timescaledb_functions.to_timestamp(_timescaledb_functions.cagg_watermark(N)), '-infinity'::timestamp with time zone))\nUNION ALL\n SELECT time_bucket('1 day'::interval, check_results.\"time\") AS bucket,\n    check_results.org_id,\n    check_results.check_id,\n    check_results.env_id,\n    count(*) AS total,\n    count(*) FILTER (WHERE (check_results.outcome = 'fail'::text)) AS failed,\n    count(*) FILTER (WHERE (check_results.outcome = 'no_data'::text)) AS no_data,\n    sum(check_results.latency_ms) AS latency_sum,\n    count(check_results.latency_ms) AS latency_count,\n    max(check_results.latency_ms) AS latency_max,\n    histogram((check_results.latency_ms)::double precision, (0)::double precision, (10000)::double precision, 100) AS latency_histogram\n   FROM check_results\n  WHERE (check_results.\"time\" >= COALESCE(_timescaledb_functions.to_timestamp(_timescaledb_functions.cagg_watermark(N)), '-infinity'::timestamp with time zone))\n  GROUP BY (time_bucket('1 day'::interval, check_results.\"time\")), check_results.org_id, check_results.check_id, check_results.env_id;",
    "uptime_daily_of_org": "{security_barrier=true}  SELECT bucket,\n    org_id,\n    check_id,\n    env_id,\n    total,\n    failed,\n    no_data,\n    latency_sum,\n    latency_count,\n    latency_max,\n    latency_histogram\n   FROM uptime_daily\n  WHERE (org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"));"
  }
};

export const migrations: Readonly<Record<string, string>> = {
  "0002-01-results.cjs": "755e391f879a0583e22adb7248cac3e0b7dd37cf48f4834e687abecda1207bf5",
  "0002-02-oncall.cjs": "8e77fbbf13f7a5dae95f2c0604da29d2e5607be19dac43031f46d6610dad45df",
  "0002-03-incidents.cjs": "e432e336486c320ae9de9b674f600934200bdf6109b95d38bc06778bca2348be",
  "0002-04-notifications.cjs": "cd3cdd8b0b0443309c75075d2d081d2786b9051b804dc93f318346e4e1eb3c78",
  "0002-05-pages.cjs": "8e8db413b5f32572991869841cfc174471ba29d981042619825e758728a73f4c"
};
