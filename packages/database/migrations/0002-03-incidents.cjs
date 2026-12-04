'use strict';
// Incidents with their grouped alerts, events and postmortems; maintenance windows; one-time action tokens of push and Telegram messages.
const { HASH, NOW, TIME, idList, label, migration, policy, rls, tenantPolicy } = require('../config/migration.cjs');

const orgId = (table) => `org_id uuid NOT NULL CONSTRAINT ${table}_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE`;
const pkey = (table) => `CONSTRAINT ${table}_pkey PRIMARY KEY (org_id, id)`;
const ofIncident = (table) =>
  `CONSTRAINT ${table}_incident_fkey FOREIGN KEY (org_id, incident_id) REFERENCES public.incidents (org_id, id) ON DELETE CASCADE`;
const json = (column, type, max) => `jsonb_typeof(${column}) = '${type}' AND octet_length(${column}::text) <= ${max}`;
/** Columns an incident decision of core/incidents writes (IncidentPatch), plus the plan base of the escalation and the AI summary. */
const PATCH = [
  'status',
  'acked_at',
  'acked_by',
  'resolved_at',
  'escalated',
  'escalation_level',
  'escalate_at',
  'escalation_waits',
  'last_notified_at',
  'last_step_at',
  'last_alert_at',
  'severity',
  'maintenance',
  'grouped_into',
  'closed_round_at',
  'policy_id',
  'escalation_plan_base',
  'ai_summary',
];
const CREATED = [
  'org_id',
  'id',
  'number',
  'kind',
  'env_id',
  'root_check_id',
  'root_service_id',
  'agent_id',
  'title',
  'started_at',
  'opened_round_at',
  'escalation_policy_snapshot',
];

module.exports = migration(__filename, {
  up: [
    // The columns of core/incidents Incident. root_check_id, root_service_id and agent_id have no foreign key: an incident outlives its
    // check, service or agent (escalation_waits 'deleted_check' is about exactly that), and the engine finds out by their absence.
    // Q-56, owner: A. The escalation policy is copied into the incident when it opens (core/oncall snapshotPolicy) and never changes
    // afterwards; the id and version of the live policy are inside the copy, policy_id stays for display. escalation_plan_base is the global
    // index of the first step of the current plan (core/oncall EscalationState.planBase).
    `CREATE TABLE public.incidents (
       ${orgId('incidents')},
       id uuid NOT NULL,
       number integer NOT NULL CONSTRAINT incidents_number_check CHECK (number >= 1),
       kind text NOT NULL CONSTRAINT incidents_kind_check CHECK (kind IN ('check', 'agent_offline')),
       env_id uuid NOT NULL,
       root_check_id uuid,
       root_service_id uuid,
       agent_id uuid,
       severity text NOT NULL CONSTRAINT incidents_severity_check CHECK (severity IN ('warning', 'critical')),
       status text NOT NULL DEFAULT 'triggered' CONSTRAINT incidents_status_check CHECK (status IN ('triggered', 'acknowledged', 'resolved')),
       title text NOT NULL CONSTRAINT incidents_title_check CHECK (${label('title', 300)}),
       started_at ${TIME} NOT NULL,
       acked_at ${TIME},
       acked_by uuid,
       resolved_at ${TIME},
       escalated boolean NOT NULL DEFAULT false,
       escalation_level integer NOT NULL DEFAULT 0 CONSTRAINT incidents_escalation_level_check CHECK (escalation_level >= 0),
       last_notified_at ${TIME},
       last_step_at ${TIME},
       last_alert_at ${TIME},
       policy_id uuid,
       escalate_at ${TIME},
       escalation_waits text CONSTRAINT incidents_escalation_waits_check
         CHECK (escalation_waits IN ('label', 'window', 'deleted_check', 'no_data', 'grouped')),
       maintenance boolean NOT NULL DEFAULT false,
       grouped_into uuid,
       opened_round_at ${TIME},
       closed_round_at ${TIME},
       escalation_policy_snapshot jsonb NOT NULL CONSTRAINT incidents_escalation_policy_snapshot_check
         CHECK (jsonb_typeof(escalation_policy_snapshot) = 'object' AND octet_length(escalation_policy_snapshot::text) <= 65536),
       escalation_plan_base integer NOT NULL DEFAULT 0 CONSTRAINT incidents_escalation_plan_base_check CHECK (escalation_plan_base >= 0),
       ai_summary jsonb CONSTRAINT incidents_ai_summary_check CHECK (octet_length(ai_summary::text) <= 1048576),
       ${pkey('incidents')},
       CONSTRAINT incidents_number_key UNIQUE (org_id, number),
       CONSTRAINT incidents_env_fkey FOREIGN KEY (org_id, env_id) REFERENCES public.environments (org_id, id) ON DELETE CASCADE,
       CONSTRAINT incidents_acked_by_fkey FOREIGN KEY (org_id, acked_by) REFERENCES public.memberships (org_id, user_id) ON DELETE SET NULL (acked_by),
       CONSTRAINT incidents_policy_fkey FOREIGN KEY (org_id, policy_id)
         REFERENCES public.escalation_policies (org_id, id) ON DELETE SET NULL (policy_id),
       CONSTRAINT incidents_grouped_into_fkey FOREIGN KEY (org_id, grouped_into) REFERENCES public.incidents (org_id, id) ON DELETE SET NULL (grouped_into),
       CONSTRAINT incidents_agent_check CHECK ((kind = 'agent_offline') = (agent_id IS NOT NULL)),
       CONSTRAINT incidents_agent_round_check CHECK (kind = 'check' OR (root_check_id IS NULL AND opened_round_at IS NULL)),
       CONSTRAINT incidents_resolved_check CHECK ((status = 'resolved') = (resolved_at IS NOT NULL)),
       CONSTRAINT incidents_acked_check CHECK (status <> 'acknowledged' OR acked_at IS NOT NULL),
       CONSTRAINT incidents_grouped_self_check CHECK (grouped_into <> id)
     );
     CREATE UNIQUE INDEX one_open_per_check ON public.incidents (org_id, root_check_id, env_id) WHERE status <> 'resolved' AND kind = 'check';
     CREATE UNIQUE INDEX one_open_per_agent ON public.incidents (org_id, agent_id, env_id) WHERE status <> 'resolved' AND kind = 'agent_offline';
     CREATE INDEX incidents_escalate_at_idx ON public.incidents (escalate_at) WHERE escalate_at IS NOT NULL AND status <> 'resolved';
     CREATE INDEX incidents_started_idx ON public.incidents (org_id, started_at DESC);
     CREATE INDEX incidents_env_idx ON public.incidents (org_id, env_id);
     CREATE INDEX incidents_acked_by_idx ON public.incidents (org_id, acked_by);
     CREATE INDEX incidents_policy_idx ON public.incidents (org_id, policy_id);
     CREATE INDEX incidents_grouped_into_idx ON public.incidents (org_id, grouped_into);
     ${rls('incidents')}
     ${tenantPolicy('incidents')}
     GRANT SELECT, INSERT (${[...CREATED, ...PATCH].join(', ')}), UPDATE (${PATCH.join(', ')}) ON public.incidents TO dozor_app;
     GRANT SELECT (org_id, id, status, escalate_at) ON public.incidents TO dozor_system;`,

    // Alerts grouped into an incident; wake is Q-28 (once per check per incident).
    `CREATE TABLE public.incident_alerts (
       ${orgId('incident_alerts')},
       incident_id uuid NOT NULL,
       check_id uuid NOT NULL,
       first_at ${TIME} NOT NULL,
       last_at ${TIME} NOT NULL,
       count integer NOT NULL DEFAULT 1 CONSTRAINT incident_alerts_count_check CHECK (count >= 1),
       wake text NOT NULL DEFAULT 'none' CONSTRAINT incident_alerts_wake_check CHECK (wake IN ('none', 'owed', 'done')),
       CONSTRAINT incident_alerts_pkey PRIMARY KEY (org_id, incident_id, check_id),
       ${ofIncident('incident_alerts')},
       CONSTRAINT incident_alerts_range_check CHECK (last_at >= first_at)
     );
     ${rls('incident_alerts')}
     ${tenantPolicy('incident_alerts')}
     GRANT SELECT, INSERT (org_id, incident_id, check_id, first_at, last_at, count, wake), UPDATE (last_at, count, wake), DELETE
       ON public.incident_alerts TO dozor_app;`,

    // Append only, with the time of the database.
    `CREATE TABLE public.incident_events (
       ${orgId('incident_events')},
       id uuid NOT NULL,
       incident_id uuid NOT NULL,
       at ${NOW},
       type text NOT NULL CONSTRAINT incident_events_type_check
         CHECK (type IN ('opened', 'notified', 'acked', 'escalated', 'note', 'status_page', 'resolved', 'grouped')),
       actor_id uuid,
       data jsonb NOT NULL CONSTRAINT incident_events_data_check CHECK (${json('data', 'object', 65536)}),
       ${pkey('incident_events')},
       ${ofIncident('incident_events')}
     );
     CREATE INDEX incident_events_incident_idx ON public.incident_events (org_id, incident_id, at);
     ${rls('incident_events')}
     ${tenantPolicy('incident_events')}
     GRANT SELECT, INSERT (org_id, id, incident_id, type, actor_id, data) ON public.incident_events TO dozor_app;`,

    `CREATE TABLE public.postmortems (
       ${orgId('postmortems')},
       id uuid NOT NULL,
       incident_id uuid NOT NULL,
       status text NOT NULL DEFAULT 'draft' CONSTRAINT postmortems_status_check CHECK (status IN ('draft', 'review', 'published')),
       body jsonb NOT NULL CONSTRAINT postmortems_body_check CHECK (${json('body', 'object', 1048576)}),
       tasks jsonb NOT NULL CONSTRAINT postmortems_tasks_check CHECK (${json('tasks', 'array', 1048576)} AND jsonb_array_length(tasks) <= 100),
       created_at ${NOW},
       updated_at ${NOW},
       ${pkey('postmortems')},
       CONSTRAINT postmortems_incident_key UNIQUE (org_id, incident_id),
       ${ofIncident('postmortems')}
     );
     CREATE TRIGGER postmortems_touch BEFORE UPDATE ON public.postmortems FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('postmortems')}
     ${tenantPolicy('postmortems')}
     GRANT SELECT, INSERT (org_id, id, incident_id, status, body, tasks), UPDATE (status, body, tasks) ON public.postmortems TO dozor_app;`,

    // service_ids of a window, a status component and an SLO: only new elements have to be services of the company (one that was there
    // before may stay after the service was deleted, it matches nothing), without repetition; the rows are locked like a foreign key.
    `CREATE FUNCTION public.check_service_ids() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     DECLARE
       found_rows integer;
       old_ids uuid[] := '{}';
       added uuid[];
     BEGIN
       IF TG_OP = 'UPDATE' THEN
         IF NEW.org_id = OLD.org_id THEN old_ids := OLD.service_ids; END IF;
       END IF;
       added := ARRAY(SELECT i FROM unnest(NEW.service_ids) AS i WHERE NOT i = ANY (old_ids));
       PERFORM 1 FROM public.services s WHERE s.org_id = NEW.org_id AND s.id = ANY (added) FOR KEY SHARE;
       GET DIAGNOSTICS found_rows = ROW_COUNT;
       IF found_rows <> cardinality(added) OR cardinality(NEW.service_ids) <> (SELECT count(DISTINCT i) FROM unnest(NEW.service_ids) AS i) THEN
         RAISE EXCEPTION USING ERRCODE = 'foreign_key_violation', MESSAGE = 'unknown or repeated service', TABLE = TG_TABLE_NAME,
           CONSTRAINT = TG_TABLE_NAME || '_service_refs';
       END IF;
       RETURN NEW;
     END $fn$;
     REVOKE ALL ON FUNCTION public.check_service_ids() FROM PUBLIC;`,

    `CREATE TABLE public.maintenance_windows (
       ${orgId('maintenance_windows')},
       id uuid NOT NULL,
       title text NOT NULL CONSTRAINT maintenance_windows_title_check CHECK (${label('title', 200)}),
       starts_at ${TIME} NOT NULL,
       ends_at ${TIME} NOT NULL,
       service_ids uuid[] NOT NULL CONSTRAINT maintenance_windows_service_ids_check
         CHECK (cardinality(service_ids) >= 1 AND ${idList('service_ids', 1000)}),
       message text NOT NULL CONSTRAINT maintenance_windows_message_check CHECK (length(message) <= 4000),
       suppress_alerts boolean NOT NULL,
       repeat text CONSTRAINT maintenance_windows_repeat_check CHECK (${label('repeat', 200)}),
       created_at ${NOW},
       ${pkey('maintenance_windows')},
       CONSTRAINT maintenance_windows_range_check CHECK (ends_at > starts_at)
     );
     CREATE INDEX maintenance_windows_ends_idx ON public.maintenance_windows (org_id, ends_at);
     CREATE TRIGGER maintenance_windows_refs BEFORE INSERT OR UPDATE OF org_id, service_ids ON public.maintenance_windows
       FOR EACH ROW EXECUTE FUNCTION public.check_service_ids();
     ${rls('maintenance_windows')}
     ${tenantPolicy('maintenance_windows')}
     GRANT SELECT, INSERT (org_id, id, title, starts_at, ends_at, service_ids, message, suppress_alerts, repeat),
       UPDATE (title, starts_at, ends_at, service_ids, message, suppress_alerts, repeat), DELETE ON public.maintenance_windows TO dozor_app;`,

    // The one-time token of the buttons of a push or Telegram message: only its hash, found before the company is known (app.lookup_hash);
    // the use is then marked in the scope of the company.
    `CREATE TABLE public.ack_tokens (
       ${orgId('ack_tokens')},
       id uuid NOT NULL,
       incident_id uuid NOT NULL,
       user_id uuid NOT NULL,
       token_hash bytea NOT NULL CONSTRAINT ack_tokens_token_hash_key UNIQUE
         CONSTRAINT ack_tokens_token_hash_check CHECK (octet_length(token_hash) = 32),
       actions text[] NOT NULL CONSTRAINT ack_tokens_actions_check
         CHECK (actions <@ ARRAY['ACK', 'ESCALATE', 'SNOOZE'] AND cardinality(actions) >= 1 AND ${idList('actions', 3)}),
       expires_at ${TIME} NOT NULL,
       used_at ${TIME},
       created_at ${NOW},
       ${pkey('ack_tokens')},
       ${ofIncident('ack_tokens')},
       CONSTRAINT ack_tokens_user_fkey FOREIGN KEY (org_id, user_id) REFERENCES public.memberships (org_id, user_id) ON DELETE CASCADE
     );
     CREATE INDEX ack_tokens_incident_idx ON public.ack_tokens (org_id, incident_id);
     CREATE INDEX ack_tokens_user_idx ON public.ack_tokens (org_id, user_id);
     CREATE INDEX ack_tokens_expires_idx ON public.ack_tokens (expires_at);
     ${rls('ack_tokens')}
     ${tenantPolicy('ack_tokens')}
     ${policy('ack_tokens', 'lookup_hash', 'SELECT', `token_hash = ${HASH}`)}
     GRANT SELECT, INSERT (org_id, id, incident_id, user_id, token_hash, actions, expires_at), UPDATE (used_at), DELETE
       ON public.ack_tokens TO dozor_app;`,
  ],
  down: [
    `DROP TABLE public.ack_tokens, public.maintenance_windows, public.postmortems, public.incident_events, public.incident_alerts, public.incidents;
     DROP FUNCTION public.check_service_ids();`,
  ],
});
