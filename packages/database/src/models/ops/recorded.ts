// What the catalog and the migrations looked like when they were reviewed (config/record.mjs). Compared, never computed.
import type { Recorded } from '../../client/area.ts';

export const recorded: Recorded = {
  "policies": {
    "agent_discoveries.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "ack_tokens.lookup_hash": {
      "using": "(token_hash = ( SELECT decode(NULLIF(current_setting('app.lookup_hash'::text, true), ''::text), 'hex'::text) AS decode))",
      "check": null
    },
    "ack_tokens.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "alert_rule_overrides.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "alert_rules.tenant": {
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
    "device_claims.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "devices.claim_delete": {
      "using": "(EXISTS ( SELECT 1\n   FROM device_claims c\n  WHERE ((c.user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\")) AND (c.token_hash = sha256(convert_to(devices.push_token, 'UTF8'::name))))))",
      "check": null
    },
    "devices.claim_read": {
      "using": "(EXISTS ( SELECT 1\n   FROM device_claims c\n  WHERE ((c.user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\")) AND (c.token_hash = sha256(convert_to(devices.push_token, 'UTF8'::name))))))",
      "check": null
    },
    "devices.member_read": {
      "using": "(EXISTS ( SELECT 1\n   FROM memberships m\n  WHERE ((m.user_id = devices.user_id) AND (m.org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\")))))",
      "check": null
    },
    "devices.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "digest_settings.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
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
    "incident_pages.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "incident_snoozes.tenant": {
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
    "outbox.claim_moved_mail": {
      "using": null,
      "check": "((kind = 'telegram_moved_email'::text) AND (( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\") IS NULL) AND (EXISTS ( SELECT 1\n   FROM memberships m\n  WHERE ((m.org_id = outbox.org_id) AND (m.user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))))) AND (EXISTS ( SELECT 1\n   FROM (telegram_claims c\n     JOIN user_contacts uc ON (((uc.type = 'telegram'::text) AND (uc.value = c.telegram_id))))\n  WHERE ((c.user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\")) AND (uc.user_id <> ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\")) AND ((uc.user_id)::text = (outbox.payload ->> 'userId'::text))))))"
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
    "oncall_vacations.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "schedule_overrides.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "scheduled_sends.tenant": {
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
    "telegram_chat_problems.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "telegram_claims.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "unsubscribe_links.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "user_contacts.claim_delete": {
      "using": "((type = 'telegram'::text) AND (EXISTS ( SELECT 1\n   FROM telegram_claims c\n  WHERE ((c.user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\")) AND (c.telegram_id = user_contacts.value)))))",
      "check": null
    },
    "user_contacts.claim_read": {
      "using": "((type = 'telegram'::text) AND (EXISTS ( SELECT 1\n   FROM telegram_claims c\n  WHERE ((c.user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\")) AND (c.telegram_id = user_contacts.value)))))",
      "check": null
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
    "public.check_agent_discoveries_bound()": "964f4bdb7c3f50bb140bc725944a08e86d2131bc28f36239da6afb62d1ea9f5c",
    "public.check_layer_members()": "3bb3a69ccfce6c32fc22457f4e597ff682415c1cff0b6c199847c0f055bea9da",
    "public.check_round_verdict_once()": "d35294190003b398b4190bf903ac196146b40bcad27f9e10b84c4b29aafd9973",
    "public.check_service_ids()": "704a71e58edadfd407b0d97c76b9f46102811cdc4e0fbfde6f6d2be8f3e653bc",
    "public.check_subscriber_components()": "f62975eee52745639283d2af444e029cd1a355c5811ec9be5b6f5dd69d248ce1",
    "public.outbox_delete_realtime_only()": "d7c78ce621bcd9bc73b679e2e12e422c684516a37a75d6d0aff8228de1dd4ffc",
    "public.reset_domain_verification()": "0264f4570d1d9da74b73184f2876d3a6013b16d15a8600cba7282ef3a3b85997"
  },
  "triggers": {
    "agent_discoveries.agent_discoveries_bound": "CREATE TRIGGER agent_discoveries_bound AFTER INSERT ON public.agent_discoveries REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION check_agent_discoveries_bound()",
    "alert_rule_overrides.alert_rule_overrides_touch": "CREATE TRIGGER alert_rule_overrides_touch BEFORE UPDATE ON public.alert_rule_overrides FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "alert_rules.alert_rules_touch": "CREATE TRIGGER alert_rules_touch BEFORE UPDATE ON public.alert_rules FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "check_results.ts_cagg_invalidation_trigger": "CREATE TRIGGER ts_cagg_invalidation_trigger AFTER INSERT OR DELETE OR UPDATE ON public.check_results FOR EACH ROW EXECUTE FUNCTION _timescaledb_functions.continuous_agg_invalidation_trigger(N)",
    "check_results.ts_insert_blocker": "CREATE TRIGGER ts_insert_blocker BEFORE INSERT ON public.check_results FOR EACH ROW EXECUTE FUNCTION _timescaledb_functions.insert_blocker()",
    "check_rounds.check_rounds_verdict_once": "CREATE TRIGGER check_rounds_verdict_once BEFORE UPDATE OF verdict ON public.check_rounds FOR EACH ROW EXECUTE FUNCTION check_round_verdict_once()",
    "digest_settings.digest_settings_touch": "CREATE TRIGGER digest_settings_touch BEFORE UPDATE ON public.digest_settings FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "escalation_policies.escalation_policies_touch": "CREATE TRIGGER escalation_policies_touch BEFORE UPDATE ON public.escalation_policies FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "maintenance_windows.maintenance_windows_refs": "CREATE TRIGGER maintenance_windows_refs BEFORE INSERT OR UPDATE OF org_id, service_ids ON public.maintenance_windows FOR EACH ROW EXECUTE FUNCTION check_service_ids()",
    "message_templates.message_templates_touch": "CREATE TRIGGER message_templates_touch BEFORE UPDATE ON public.message_templates FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "notification_channels.notification_channels_touch": "CREATE TRIGGER notification_channels_touch BEFORE UPDATE ON public.notification_channels FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "outbox.outbox_delete_realtime_only": "CREATE TRIGGER outbox_delete_realtime_only BEFORE DELETE ON public.outbox FOR EACH ROW WHEN ((old.kind <> 'realtime'::text)) EXECUTE FUNCTION outbox_delete_realtime_only()",
    "postmortems.postmortems_touch": "CREATE TRIGGER postmortems_touch BEFORE UPDATE ON public.postmortems FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "schedule_layers.schedule_layers_refs": "CREATE TRIGGER schedule_layers_refs BEFORE INSERT OR UPDATE OF org_id, members ON public.schedule_layers FOR EACH ROW EXECUTE FUNCTION check_layer_members()",
    "schedules.schedules_touch": "CREATE TRIGGER schedules_touch BEFORE UPDATE ON public.schedules FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "slos.slos_refs": "CREATE TRIGGER slos_refs BEFORE INSERT OR UPDATE OF org_id, service_ids ON public.slos FOR EACH ROW EXECUTE FUNCTION check_service_ids()",
    "slos.slos_touch": "CREATE TRIGGER slos_touch BEFORE UPDATE ON public.slos FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "status_components.status_components_refs": "CREATE TRIGGER status_components_refs BEFORE INSERT OR UPDATE OF org_id, service_ids ON public.status_components FOR EACH ROW EXECUTE FUNCTION check_service_ids()",
    "status_pages.status_pages_domain": "CREATE TRIGGER status_pages_domain BEFORE UPDATE OF custom_domain ON public.status_pages FOR EACH ROW EXECUTE FUNCTION reset_domain_verification()",
    "status_pages.status_pages_touch": "CREATE TRIGGER status_pages_touch BEFORE UPDATE ON public.status_pages FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "subscribers.subscribers_refs": "CREATE TRIGGER subscribers_refs BEFORE INSERT OR UPDATE OF org_id, page_id, component_ids ON public.subscribers FOR EACH ROW EXECUTE FUNCTION check_subscriber_components()",
    "user_rules.user_rules_touch": "CREATE TRIGGER user_rules_touch BEFORE UPDATE ON public.user_rules FOR EACH ROW EXECUTE FUNCTION touch_updated_at()"
  },
  "views": {
    "check_results_1h": "  SELECT _materialized_hypertable_N.bucket,\n    _materialized_hypertable_N.org_id,\n    _materialized_hypertable_N.check_id,\n    _materialized_hypertable_N.env_id,\n    _materialized_hypertable_N.total,\n    _materialized_hypertable_N.failed,\n    _materialized_hypertable_N.no_data,\n    _materialized_hypertable_N.latency_sum,\n    _materialized_hypertable_N.latency_count,\n    _materialized_hypertable_N.latency_max,\n    _materialized_hypertable_N.latency_histogram\n   FROM _timescaledb_internal._materialized_hypertable_N\n  WHERE (_materialized_hypertable_N.bucket < COALESCE(_timescaledb_functions.to_timestamp(_timescaledb_functions.cagg_watermark(N)), '-infinity'::timestamp with time zone))\nUNION ALL\n SELECT time_bucket('01:00:00'::interval, check_results.\"time\") AS bucket,\n    check_results.org_id,\n    check_results.check_id,\n    check_results.env_id,\n    count(*) AS total,\n    count(*) FILTER (WHERE (check_results.outcome = 'fail'::text)) AS failed,\n    count(*) FILTER (WHERE (check_results.outcome = 'no_data'::text)) AS no_data,\n    sum(check_results.latency_ms) AS latency_sum,\n    count(check_results.latency_ms) AS latency_count,\n    max(check_results.latency_ms) AS latency_max,\n    histogram((check_results.latency_ms)::double precision, (0)::double precision, (10000)::double precision, 100) FILTER (WHERE (check_results.latency_ms IS NOT NULL)) AS latency_histogram\n   FROM check_results\n  WHERE (check_results.\"time\" >= COALESCE(_timescaledb_functions.to_timestamp(_timescaledb_functions.cagg_watermark(N)), '-infinity'::timestamp with time zone))\n  GROUP BY (time_bucket('01:00:00'::interval, check_results.\"time\")), check_results.org_id, check_results.check_id, check_results.env_id;",
    "check_results_1h_of_org": "{security_barrier=true}  SELECT bucket,\n    org_id,\n    check_id,\n    env_id,\n    total,\n    failed,\n    no_data,\n    latency_sum,\n    latency_count,\n    latency_max,\n    latency_histogram\n   FROM check_results_1h\n  WHERE (org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"));",
    "check_results_1m": "  SELECT _materialized_hypertable_N.bucket,\n    _materialized_hypertable_N.org_id,\n    _materialized_hypertable_N.check_id,\n    _materialized_hypertable_N.env_id,\n    _materialized_hypertable_N.total,\n    _materialized_hypertable_N.failed,\n    _materialized_hypertable_N.no_data,\n    _materialized_hypertable_N.latency_sum,\n    _materialized_hypertable_N.latency_count,\n    _materialized_hypertable_N.latency_max\n   FROM _timescaledb_internal._materialized_hypertable_N\n  WHERE (_materialized_hypertable_N.bucket < COALESCE(_timescaledb_functions.to_timestamp(_timescaledb_functions.cagg_watermark(N)), '-infinity'::timestamp with time zone))\nUNION ALL\n SELECT time_bucket('00:01:00'::interval, check_results.\"time\") AS bucket,\n    check_results.org_id,\n    check_results.check_id,\n    check_results.env_id,\n    count(*) AS total,\n    count(*) FILTER (WHERE (check_results.outcome = 'fail'::text)) AS failed,\n    count(*) FILTER (WHERE (check_results.outcome = 'no_data'::text)) AS no_data,\n    sum(check_results.latency_ms) AS latency_sum,\n    count(check_results.latency_ms) AS latency_count,\n    max(check_results.latency_ms) AS latency_max\n   FROM check_results\n  WHERE (check_results.\"time\" >= COALESCE(_timescaledb_functions.to_timestamp(_timescaledb_functions.cagg_watermark(N)), '-infinity'::timestamp with time zone))\n  GROUP BY (time_bucket('00:01:00'::interval, check_results.\"time\")), check_results.org_id, check_results.check_id, check_results.env_id;",
    "check_results_1m_of_org": "{security_barrier=true}  SELECT bucket,\n    org_id,\n    check_id,\n    env_id,\n    total,\n    failed,\n    no_data,\n    latency_sum,\n    latency_count,\n    latency_max\n   FROM check_results_1m\n  WHERE (org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"));",
    "check_results_of_org": "{security_barrier=true,check_option=cascaded}  SELECT \"time\",\n    org_id,\n    check_id,\n    env_id,\n    location,\n    round_at,\n    outcome,\n    latency_ms,\n    status,\n    error,\n    payload\n   FROM check_results\n  WHERE (org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"));",
    "uptime_daily": "  SELECT _materialized_hypertable_N.bucket,\n    _materialized_hypertable_N.org_id,\n    _materialized_hypertable_N.check_id,\n    _materialized_hypertable_N.env_id,\n    _materialized_hypertable_N.total,\n    _materialized_hypertable_N.failed,\n    _materialized_hypertable_N.no_data,\n    _materialized_hypertable_N.latency_sum,\n    _materialized_hypertable_N.latency_count,\n    _materialized_hypertable_N.latency_max,\n    _materialized_hypertable_N.latency_histogram\n   FROM _timescaledb_internal._materialized_hypertable_N\n  WHERE (_materialized_hypertable_N.bucket < COALESCE(_timescaledb_functions.to_timestamp(_timescaledb_functions.cagg_watermark(N)), '-infinity'::timestamp with time zone))\nUNION ALL\n SELECT time_bucket('1 day'::interval, check_results.\"time\") AS bucket,\n    check_results.org_id,\n    check_results.check_id,\n    check_results.env_id,\n    count(*) AS total,\n    count(*) FILTER (WHERE (check_results.outcome = 'fail'::text)) AS failed,\n    count(*) FILTER (WHERE (check_results.outcome = 'no_data'::text)) AS no_data,\n    sum(check_results.latency_ms) AS latency_sum,\n    count(check_results.latency_ms) AS latency_count,\n    max(check_results.latency_ms) AS latency_max,\n    histogram((check_results.latency_ms)::double precision, (0)::double precision, (10000)::double precision, 100) FILTER (WHERE (check_results.latency_ms IS NOT NULL)) AS latency_histogram\n   FROM check_results\n  WHERE (check_results.\"time\" >= COALESCE(_timescaledb_functions.to_timestamp(_timescaledb_functions.cagg_watermark(N)), '-infinity'::timestamp with time zone))\n  GROUP BY (time_bucket('1 day'::interval, check_results.\"time\")), check_results.org_id, check_results.check_id, check_results.env_id;",
    "uptime_daily_of_org": "{security_barrier=true}  SELECT bucket,\n    org_id,\n    check_id,\n    env_id,\n    total,\n    failed,\n    no_data,\n    latency_sum,\n    latency_count,\n    latency_max,\n    latency_histogram\n   FROM uptime_daily\n  WHERE (org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"));"
  }
};

export const migrations: Readonly<Record<string, string>> = {
  "0002-01-results.cjs": "98b6226a09ddc482a0b2dd9223027782190da6ff350909018d87747e1792f83d",
  "0002-02-oncall.cjs": "3c9b902470ea78fcd1d9e740451a3c6104fd25304e6afb384f42bc0c1491665d",
  "0002-03-incidents.cjs": "b98fda68c707796aa988111d6e7a8a1161d7e4511ee7e569b173e1fda527bbcf",
  "0002-04-notifications.cjs": "6ab05f4aa9622b8c44d5a80a46bda9d613a86dd7f578cc54d58ff15a17753c82",
  "0002-05-pages.cjs": "c3a63329ff7aa555c561fd167be35ddf57d67eb1d0755941dc6a4826366a1800",
  "0002-06-environments.cjs": "3f5d8f0973f8c0f87a511052ff45df49c14692c2b4727a9bd7b525ffddf08d76",
  "0003-02-deploy-note-unique.cjs": "506f5108f4294ecb2e76960965b971ee8db2844b1755229f7aae5d54644cd3e1",
  "0003-21-outbox-children.cjs": "81fc9aa43fcdc22f400f68abc574c08f2274b084605d1bf3332c0df74bcf63e3",
  "0003-70-incidents-resolved-idx.cjs": "8c395606419eb68ddec362dd5b0419f65281984d5b4dc05bf1fd415591d193bc",
  "0003-80-check-rounds-invalid.cjs": "22038f8ca743c77360c45085af3b20140e196b04422e7de5ad5257f42396190f",
  "0003-90-alert-rules-digest.cjs": "5e24ded3fd94be9cf78a1469b69bcf32687e43102c8be73782ba17472526de38",
  "0003-91-incident-snoozes.cjs": "e22e345315a0ec28e461beb50dbfb32e550e08faffe5e881ea647b9c4383d0b9",
  "0003-92-outbox-realtime.cjs": "676c8dacb442348a0c8deea5a25d1c3130a0b2ddc531225ec21fc2501fa95458",
  "0003-93-scheduled-sends.cjs": "9dac60cad9532f981e69626956dc9e3386d8c2c86ae763c49823865236455ae0",
  "0003-94-outbox-pending-narrow.cjs": "07396fd28908f162701693fe598902084de8e1257576ac766f6727863bb4b593",
  "0003-96-agent-discoveries.cjs": "a3ef6f4fed6d9e7a04081b80e51aaab124c44b58fadcc926586a340744eda5f5",
  "0003-98-latency-histogram-nulls.cjs": "8162179b8e1aa13486745cff60c69aff3c9cc510ffd9f1fbc5878955c4d09906",
  "0004-02-device-claims.cjs": "70c47af37d49d0ee2842a954df2bb9f14b8e032e1fa0566677396296b02bbd9e",
  "0004-03-outbox-invite-mail.cjs": "867f3b5e9a0083ec53a10fdb644da87489389abc9c6cd6c90f6c553b1b0c0ed0",
  "0004-05-telegram-chat-problems.cjs": "a2480d568e53cdc597a348ed4d00f0012762a8523e74d66fdbb7f3de605420d1",
  "0004-07-history-indexes.cjs": "2c8b40cbc65a1002d3c3f912b1041fe3208b2e72db613354bb65affe981eb189",
  "0004-09-incident-alerts-first-idx.cjs": "9c2e05d40de1cc1090c336c73fbce07b64c56e0d4d1712a4c6adaa3c761290d1",
  "0004-10-heartbeat-runs-event-idx.cjs": "3c2329c0396dbe60c9400616667ff91e69ed60487b049de9e640373e34ea2a99",
  "0004-12-subscriber-link-hashes.cjs": "1a0c9416ac009f08713b04048bde9c6efdd278a9a6ba052e50d4cc24e439e394",
  "0004-16-incident-pages.cjs": "de126cd4f616c1d90891d3db80c29ab1b1b20f542a43303bdc7f751f100a6b32",
  "0004-18-telegram-claims.cjs": "d6774493fdca1db6796510b09db6ba4df5fe415ae7554dad90868a5828b32937",
  "0004-20-outbox-account-mail.cjs": "0212022158ea073227a97d5294221ebebc2cd2cb2111a706de76cb86f29c20d4",
  "0004-21-incident-events-engine-clock.cjs": "27a020df0866fa12ccfe6639b630477e9f339966bbb4f22428bcb7bfcf85c784",
  "0004-22-telegram-moved-mail.cjs": "992e56ffa3ad540340311856a0bd101695d9c68651f59829c56b50bca3c5eaf1",
  "0004-23-override-created-clock.cjs": "ede37fb6bf1d1d806fa680c27c2b7ac36a1264fba25c9a4c87b4f9b7fe43be57",
  "0004-26-oncall-vacations.cjs": "8a20dc953f3baec872b48160a79f79ab2dc92aa813c2f8b2f46cdd59f3b7a32b"
};
