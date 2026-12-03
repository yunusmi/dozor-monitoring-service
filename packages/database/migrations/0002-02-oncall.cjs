'use strict';
// On-call: schedules with their layers, overrides and swap requests (core/oncall), escalation policies with steps and bindings.
const { NOW, TIME, idList, label, migration, rls, tenantPolicy } = require('../config/migration.cjs');

const orgId = (table) => `org_id uuid NOT NULL CONSTRAINT ${table}_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE`;
const pkey = (table) => `CONSTRAINT ${table}_pkey PRIMARY KEY (org_id, id)`;
/** A person of the schedule is a member of the company: when the membership ends, the rows of that person go. */
const member = (table, column) =>
  `CONSTRAINT ${table}_${column}_fkey FOREIGN KEY (org_id, ${column}) REFERENCES public.memberships (org_id, user_id) ON DELETE CASCADE`;
const CHECK_KINDS = ['http', 'ssl', 'dns', 'tcp', 'postgres', 'redis', 'rabbitmq', 'kafka', 'k8s', 'node', 'heartbeat'];

module.exports = migration(__filename, {
  up: [
    // Q-32: anchor_date is the local date of the first shift and falls on handoff_dow (ISO, 1 = Monday). Q-40: one person is never in both
    // layers at once, so same_person_both_layers is false unless a later decision allows it (core/oncall: false = 'forbid', true = 'allow').
    `CREATE TABLE public.schedules (
       ${orgId('schedules')},
       id uuid NOT NULL,
       name text NOT NULL CONSTRAINT schedules_name_check CHECK (${label('name', 120)}),
       team text CONSTRAINT schedules_team_check CHECK (${label('team', 80)}),
       timezone text NOT NULL CONSTRAINT schedules_timezone_check CHECK (length(timezone) BETWEEN 1 AND 64),
       handoff_dow integer NOT NULL CONSTRAINT schedules_handoff_dow_check CHECK (handoff_dow BETWEEN 1 AND 7),
       handoff_time time NOT NULL,
       anchor_date date NOT NULL,
       same_person_both_layers boolean NOT NULL DEFAULT false,
       created_at ${NOW},
       updated_at ${NOW},
       ${pkey('schedules')},
       CONSTRAINT schedules_anchor_check CHECK (extract(isodow FROM anchor_date) = handoff_dow)
     );
     CREATE TRIGGER schedules_touch BEFORE UPDATE ON public.schedules FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('schedules')}
     ${tenantPolicy('schedules')}
     GRANT SELECT, INSERT (org_id, id, name, team, timezone, handoff_dow, handoff_time, anchor_date, same_person_both_layers),
       UPDATE (name, team, timezone, handoff_dow, handoff_time, anchor_date, same_person_both_layers), DELETE ON public.schedules TO dozor_app;`,

    // Members in rotation order. Only new elements have to be members of the company (an element that was there before may stay after
    // the person left: core/oncall skips an unknown person). The membership rows are locked like the rows of a foreign key.
    `CREATE TABLE public.schedule_layers (
       ${orgId('schedule_layers')},
       id uuid NOT NULL,
       schedule_id uuid NOT NULL,
       kind text NOT NULL CONSTRAINT schedule_layers_kind_check CHECK (kind IN ('primary', 'secondary')),
       rotation_days integer NOT NULL CONSTRAINT schedule_layers_rotation_check CHECK (rotation_days BETWEEN 1 AND 365),
       members uuid[] NOT NULL CONSTRAINT schedule_layers_members_check CHECK (cardinality(members) >= 1 AND ${idList('members', 100)}),
       offset_days integer NOT NULL DEFAULT 0 CONSTRAINT schedule_layers_offset_check CHECK (offset_days BETWEEN 0 AND 365),
       restrictions jsonb CONSTRAINT schedule_layers_restrictions_check
         CHECK (jsonb_typeof(restrictions) IN ('array', 'object') AND octet_length(restrictions::text) <= 65536),
       ${pkey('schedule_layers')},
       CONSTRAINT schedule_layers_schedule_fkey FOREIGN KEY (org_id, schedule_id) REFERENCES public.schedules (org_id, id) ON DELETE CASCADE
     );
     CREATE INDEX schedule_layers_schedule_idx ON public.schedule_layers (org_id, schedule_id);
     CREATE FUNCTION public.check_layer_members() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     DECLARE
       found_rows integer;
       old_ids uuid[] := '{}';
       added uuid[];
     BEGIN
       IF TG_OP = 'UPDATE' THEN
         IF NEW.org_id = OLD.org_id THEN old_ids := OLD.members; END IF;
       END IF;
       added := ARRAY(SELECT DISTINCT i FROM unnest(NEW.members) AS i WHERE NOT i = ANY (old_ids));
       PERFORM 1 FROM public.memberships m WHERE m.org_id = NEW.org_id AND m.user_id = ANY (added) FOR KEY SHARE;
       GET DIAGNOSTICS found_rows = ROW_COUNT;
       IF found_rows <> cardinality(added) THEN
         RAISE EXCEPTION USING ERRCODE = 'foreign_key_violation', MESSAGE = 'a member of a layer is not a member of the company',
           TABLE = 'schedule_layers', CONSTRAINT = 'schedule_layers_member_refs';
       END IF;
       RETURN NEW;
     END $fn$;
     REVOKE ALL ON FUNCTION public.check_layer_members() FROM PUBLIC;
     CREATE TRIGGER schedule_layers_refs BEFORE INSERT OR UPDATE OF org_id, members ON public.schedule_layers
       FOR EACH ROW EXECUTE FUNCTION public.check_layer_members();
     ${rls('schedule_layers')}
     ${tenantPolicy('schedule_layers')}
     GRANT SELECT, INSERT (org_id, id, schedule_id, kind, rotation_days, members, offset_days, restrictions),
       UPDATE (kind, rotation_days, members, offset_days, restrictions), DELETE ON public.schedule_layers TO dozor_app;`,

    // Of two overlapping overrides the one created later wins (Q-44), so created_at is part of the row. An override made by an accepted swap
    // carries the id of the swap, any opaque text (core/oncall).
    `CREATE TABLE public.schedule_overrides (
       ${orgId('schedule_overrides')},
       id uuid NOT NULL,
       schedule_id uuid NOT NULL,
       kind text NOT NULL CONSTRAINT schedule_overrides_kind_check CHECK (kind IN ('manual', 'swap')),
       user_id uuid NOT NULL,
       starts_at ${TIME} NOT NULL,
       ends_at ${TIME} NOT NULL,
       created_by uuid,
       swap_id text CONSTRAINT schedule_overrides_swap_id_check CHECK (length(swap_id) BETWEEN 1 AND 64),
       created_at ${NOW},
       ${pkey('schedule_overrides')},
       CONSTRAINT schedule_overrides_schedule_fkey FOREIGN KEY (org_id, schedule_id) REFERENCES public.schedules (org_id, id) ON DELETE CASCADE,
       ${member('schedule_overrides', 'user_id')},
       CONSTRAINT schedule_overrides_created_by_fkey FOREIGN KEY (org_id, created_by)
         REFERENCES public.memberships (org_id, user_id) ON DELETE SET NULL (created_by),
       CONSTRAINT schedule_overrides_range_check CHECK (ends_at > starts_at),
       CONSTRAINT schedule_overrides_swap_check CHECK ((kind = 'swap') = (swap_id IS NOT NULL))
     );
     CREATE INDEX schedule_overrides_schedule_idx ON public.schedule_overrides (org_id, schedule_id, ends_at);
     CREATE INDEX schedule_overrides_user_idx ON public.schedule_overrides (org_id, user_id);
     CREATE INDEX schedule_overrides_created_by_idx ON public.schedule_overrides (org_id, created_by);
     ${rls('schedule_overrides')}
     ${tenantPolicy('schedule_overrides')}
     GRANT SELECT, INSERT (org_id, id, schedule_id, kind, user_id, starts_at, ends_at, created_by, swap_id), DELETE
       ON public.schedule_overrides TO dozor_app;`,

    // core/oncall refuses a swap with oneself (oncall.swap.same_user); the database does not repeat that rule.
    `CREATE TABLE public.swap_requests (
       ${orgId('swap_requests')},
       id uuid NOT NULL,
       schedule_id uuid NOT NULL,
       from_user_id uuid NOT NULL,
       to_user_id uuid NOT NULL,
       starts_at ${TIME} NOT NULL,
       ends_at ${TIME} NOT NULL,
       status text NOT NULL DEFAULT 'pending' CONSTRAINT swap_requests_status_check
         CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled', 'expired')),
       created_at ${NOW},
       decided_at ${TIME},
       ${pkey('swap_requests')},
       CONSTRAINT swap_requests_schedule_fkey FOREIGN KEY (org_id, schedule_id) REFERENCES public.schedules (org_id, id) ON DELETE CASCADE,
       ${member('swap_requests', 'from_user_id')},
       ${member('swap_requests', 'to_user_id')},
       CONSTRAINT swap_requests_range_check CHECK (ends_at > starts_at),
       CONSTRAINT swap_requests_decided_check CHECK ((status = 'pending') = (decided_at IS NULL))
     );
     CREATE INDEX swap_requests_schedule_idx ON public.swap_requests (org_id, schedule_id, status);
     CREATE INDEX swap_requests_from_idx ON public.swap_requests (org_id, from_user_id);
     CREATE INDEX swap_requests_to_idx ON public.swap_requests (org_id, to_user_id);
     ${rls('swap_requests')}
     ${tenantPolicy('swap_requests')}
     GRANT SELECT, INSERT (org_id, id, schedule_id, from_user_id, to_user_id, starts_at, ends_at), UPDATE (status, decided_at), DELETE
       ON public.swap_requests TO dozor_app;`,

    // version grows with every edit of the policy or of its steps (core/oncall Policy.version); the API raises it in the same transaction.
    // repeat_pause_min: the pause between two cycles of the policy (Q-19: per policy, 0 to 1440 minutes, 15 by default).
    `CREATE TABLE public.escalation_policies (
       ${orgId('escalation_policies')},
       id uuid NOT NULL,
       name text NOT NULL CONSTRAINT escalation_policies_name_check CHECK (${label('name', 120)}),
       repeat_times integer NOT NULL DEFAULT 0 CONSTRAINT escalation_policies_repeat_check CHECK (repeat_times BETWEEN 0 AND 20),
       repeat_pause_min integer NOT NULL DEFAULT 15 CONSTRAINT escalation_policies_pause_check CHECK (repeat_pause_min BETWEEN 0 AND 1440),
       version integer NOT NULL DEFAULT 1 CONSTRAINT escalation_policies_version_check CHECK (version >= 1),
       created_at ${NOW},
       updated_at ${NOW},
       ${pkey('escalation_policies')}
     );
     CREATE TRIGGER escalation_policies_touch BEFORE UPDATE ON public.escalation_policies FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('escalation_policies')}
     ${tenantPolicy('escalation_policies')}
     GRANT SELECT, INSERT (org_id, id, name, repeat_times, repeat_pause_min, version), UPDATE (name, repeat_times, repeat_pause_min, version),
       DELETE ON public.escalation_policies TO dozor_app;`,

    // Positions are unique per policy; deferrable, so that a reorder can swap two in one transaction.
    `CREATE TABLE public.policy_steps (
       ${orgId('policy_steps')},
       id uuid NOT NULL,
       policy_id uuid NOT NULL,
       position integer NOT NULL CONSTRAINT policy_steps_position_check CHECK (position BETWEEN 0 AND 19),
       delay_min integer NOT NULL CONSTRAINT policy_steps_delay_check CHECK (delay_min BETWEEN 0 AND 1440),
       targets jsonb NOT NULL CONSTRAINT policy_steps_targets_check
         CHECK (jsonb_typeof(targets) = 'array' AND jsonb_array_length(targets) BETWEEN 1 AND 20 AND octet_length(targets::text) <= 65536),
       ${pkey('policy_steps')},
       CONSTRAINT policy_steps_position_key UNIQUE (org_id, policy_id, position) DEFERRABLE INITIALLY IMMEDIATE,
       CONSTRAINT policy_steps_policy_fkey FOREIGN KEY (org_id, policy_id) REFERENCES public.escalation_policies (org_id, id) ON DELETE CASCADE
     );
     ${rls('policy_steps')}
     ${tenantPolicy('policy_steps')}
     GRANT SELECT, INSERT (org_id, id, policy_id, position, delay_min, targets), UPDATE (position, delay_min, targets), DELETE
       ON public.policy_steps TO dozor_app;`,

    // Which incidents a policy takes: a NULL field is "any".
    `CREATE TABLE public.policy_bindings (
       ${orgId('policy_bindings')},
       id uuid NOT NULL,
       policy_id uuid NOT NULL,
       service_id uuid,
       check_kind text CONSTRAINT policy_bindings_check_kind_check CHECK (check_kind IN (${CHECK_KINDS.map((k) => `'${k}'`).join(', ')})),
       severity text CONSTRAINT policy_bindings_severity_check CHECK (severity IN ('warning', 'critical')),
       ${pkey('policy_bindings')},
       CONSTRAINT policy_bindings_match_key UNIQUE NULLS NOT DISTINCT (org_id, policy_id, service_id, check_kind, severity),
       CONSTRAINT policy_bindings_policy_fkey FOREIGN KEY (org_id, policy_id) REFERENCES public.escalation_policies (org_id, id) ON DELETE CASCADE,
       CONSTRAINT policy_bindings_service_fkey FOREIGN KEY (org_id, service_id) REFERENCES public.services (org_id, id) ON DELETE CASCADE
     );
     CREATE INDEX policy_bindings_service_idx ON public.policy_bindings (org_id, service_id);
     ${rls('policy_bindings')}
     ${tenantPolicy('policy_bindings')}
     GRANT SELECT, INSERT (org_id, id, policy_id, service_id, check_kind, severity), DELETE ON public.policy_bindings TO dozor_app;`,
  ],
  down: [
    `DROP TABLE public.policy_bindings, public.policy_steps, public.escalation_policies, public.swap_requests, public.schedule_overrides,
       public.schedule_layers, public.schedules;
     DROP FUNCTION public.check_layer_members();`,
  ],
});
