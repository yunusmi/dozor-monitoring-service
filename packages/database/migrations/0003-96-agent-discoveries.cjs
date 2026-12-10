'use strict';
// Services an agent found in its networks (T-252; API.md agent protocol `discover.result [{kind, host, port}]`, README O4 "автообнаружение").
// One row per (agent, kind, host, port), at most 1000 per agent; a new discover.result replaces the agent's whole list in one transaction
// (the gateway: agent row locked FOR NO KEY UPDATE, DELETE, INSERT). The rows go with their agent and their company (ON DELETE CASCADE).
// agents.discovered_at: when the stored list was received (database clock), NULL while the agent has reported none, so "nothing found" and
// "not reported yet" differ also for an empty list. agents.discovery_connected_at: the database time of the connection that sent it; the
// protocol has no time or sequence of its own, so a list sent over an OLDER connection (a write still in flight when the agent reconnected)
// never replaces one of a newer connection. Within one connection the messages are handled in order, the later list wins.
// The bound is a statement trigger as well, so a writer that forgets it cannot store more: it locks the agents it wrote for (FOR NO KEY
// UPDATE, the lock of the gateway, so two writers of one agent are counted one after the other) and counts their rows. That relies on
// READ COMMITTED (the level of every scope of @dozor/database): the count after the lock sees what the writer before committed. Under
// REPEATABLE READ or SERIALIZABLE the count would use the snapshot taken before the lock wait and could let two writers pass 1000.
const { TIME, migration, rls, tenantPolicy } = require('../config/migration.cjs');

// SERVICE_TYPES of @dozor/database core (contracts ServiceType): the kinds of the protocol's DiscoveredItem.
const KINDS = "'http', 'postgres', 'redis', 'rabbitmq', 'kafka', 'server', 'cron', 'k8s'";

module.exports = migration(__filename, {
  up: [
    `ALTER TABLE public.agents ADD COLUMN discovered_at ${TIME}, ADD COLUMN discovery_connected_at ${TIME},
       ADD CONSTRAINT agents_discovery_check CHECK ((discovered_at IS NULL) = (discovery_connected_at IS NULL));
     GRANT UPDATE (discovered_at, discovery_connected_at) ON public.agents TO dozor_app;
     CREATE TABLE public.agent_discoveries (
       org_id uuid NOT NULL CONSTRAINT agent_discoveries_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE,
       agent_id uuid NOT NULL,
       kind text NOT NULL CONSTRAINT agent_discoveries_kind_check CHECK (kind IN (${KINDS})),
       host text NOT NULL CONSTRAINT agent_discoveries_host_check CHECK (host ~ '^[0-9a-z._:%-]{1,253}$'),
       port integer NOT NULL CONSTRAINT agent_discoveries_port_check CHECK (port BETWEEN 1 AND 65535),
       seen_at ${TIME} NOT NULL,
       CONSTRAINT agent_discoveries_pkey PRIMARY KEY (org_id, agent_id, kind, host, port),
       CONSTRAINT agent_discoveries_agent_fkey FOREIGN KEY (org_id, agent_id) REFERENCES public.agents (org_id, id) ON DELETE CASCADE
     );
     CREATE FUNCTION public.check_agent_discoveries_bound() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     BEGIN
       PERFORM 1 FROM public.agents a WHERE (a.org_id, a.id) IN (SELECT DISTINCT n.org_id, n.agent_id FROM added n)
         ORDER BY a.org_id, a.id FOR NO KEY UPDATE OF a;
       IF EXISTS (SELECT 1 FROM public.agent_discoveries d WHERE (d.org_id, d.agent_id) IN (SELECT DISTINCT n.org_id, n.agent_id FROM added n)
                   GROUP BY d.org_id, d.agent_id HAVING count(*) > 1000) THEN
         RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'an agent has at most 1000 discovered services',
           TABLE = 'agent_discoveries', CONSTRAINT = 'agent_discoveries_bound';
       END IF;
       RETURN NULL;
     END $fn$;
     CREATE TRIGGER agent_discoveries_bound AFTER INSERT ON public.agent_discoveries REFERENCING NEW TABLE AS added
       FOR EACH STATEMENT EXECUTE FUNCTION public.check_agent_discoveries_bound();
     REVOKE ALL ON FUNCTION public.check_agent_discoveries_bound() FROM PUBLIC;
     ${rls('agent_discoveries')}
     ${tenantPolicy('agent_discoveries')}
     GRANT SELECT, INSERT (org_id, agent_id, kind, host, port, seen_at), DELETE ON public.agent_discoveries TO dozor_app;`,
  ],
  down: [
    `DROP TABLE public.agent_discoveries;
     DROP FUNCTION public.check_agent_discoveries_bound();
     REVOKE UPDATE (discovered_at, discovery_connected_at) ON public.agents FROM dozor_app;
     ALTER TABLE public.agents DROP CONSTRAINT agents_discovery_check, DROP COLUMN discovery_connected_at, DROP COLUMN discovered_at;`,
  ],
});
