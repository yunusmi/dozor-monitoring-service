'use strict';
// Demo data for development: fixed ids, invented names, addresses in the reserved domains .invalid and .example. Nobody can sign in with
// it: no password, and the hashes are not hashes of anything that has the form of a token. Runs again without a change (db:seed:all runs
// every seeder every time), in one transaction, and refuses everything that is not a development database on this machine.
const { createHash } = require('node:crypto');
const { inTransaction, refuse, withoutForce } = require('../config/migration.cjs');

const id = (n) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ORG = id(1);
const OWNER = id(2);
const ENGINEER = id(3);
const PRODUCTION = id(11);
const STAGING = id(12);
const GATEWAY = id(21);
const DATABASE = id(22);
const AGENT = id(31);
const TABLES = ['users', 'orgs', 'org_settings', 'environments', 'memberships', 'services', 'service_envs', 'service_deps', 'agents', 'checks'];
const hash = (label) => `decode('${createHash('sha256').update(`dozor demo, no token: ${label}`).digest('hex')}', 'hex')`;
const list = (...ids) => `ARRAY['${ids.join("', '")}']::uuid[]`;

/** The environment must say "development" and the server must be the one on this machine. Asked before a connection is opened. */
function refuseOutsideDevelopment({ config }) {
  if (process.env.NODE_ENV !== 'development') throw refuse('demo data is only for development: set NODE_ENV=development');
  if (!['127.0.0.1', 'localhost', '::1'].includes(config.host)) throw refuse('demo data is only for a database on this machine');
  if (!/^dozor(_[a-z0-9_]+)?$/.test(config.database)) throw refuse('demo data is only for a development database');
}

/** A database with companies that are not ours is somebody's data. */
async function refuseOtherCompanies(q) {
  const [other] = await q(`SELECT 1 FROM public.orgs WHERE id <> '${ORG}' LIMIT 1`);
  if (other.length > 0) throw refuse('demo data is only for a database without other companies');
}

const up = [
  `INSERT INTO public.users (id, email, email_verified_at, name, locale, timezone) VALUES
     ('${OWNER}', 'owner@demo.invalid', '2026-01-01Z', 'Demo Owner', 'ru', 'Europe/Moscow'),
     ('${ENGINEER}', 'engineer@demo.invalid', '2026-01-01Z', 'Demo Engineer', 'en', 'Europe/Berlin') ON CONFLICT DO NOTHING`,
  `INSERT INTO public.orgs (id, name, slug, region, timezone) VALUES ('${ORG}', 'Demo', 'demo-company', 'eu', 'Europe/Berlin') ON CONFLICT DO NOTHING`,
  `INSERT INTO public.org_settings (org_id) VALUES ('${ORG}') ON CONFLICT DO NOTHING`,
  `INSERT INTO public.environments (org_id, id, name, key, oncall_enabled, copied_from) VALUES
     ('${ORG}', '${PRODUCTION}', 'Production', 'production', true, NULL),
     ('${ORG}', '${STAGING}', 'Staging', 'staging', false, '${PRODUCTION}') ON CONFLICT DO NOTHING`,
  `INSERT INTO public.memberships (org_id, user_id, role, scope_kind, env_scope, teams) VALUES
     ('${ORG}', '${OWNER}', 'owner', 'all', '{}', '{}'),
     ('${ORG}', '${ENGINEER}', 'engineer', 'list', ${list(STAGING)}, '{Backend}') ON CONFLICT DO NOTHING`,
  `INSERT INTO public.services (org_id, id, name, type, owner_team) VALUES
     ('${ORG}', '${GATEWAY}', 'gateway', 'http', 'Backend'),
     ('${ORG}', '${DATABASE}', 'main-database', 'postgres', 'Backend') ON CONFLICT DO NOTHING`,
  `INSERT INTO public.service_envs (org_id, service_id, env_id, base_url, address_via) VALUES
     ('${ORG}', '${GATEWAY}', '${PRODUCTION}', 'https://gateway.demo.example', 'cloud'),
     ('${ORG}', '${GATEWAY}', '${STAGING}', 'https://stage.gateway.demo.example', 'cloud'),
     ('${ORG}', '${DATABASE}', '${PRODUCTION}', '10.0.0.5:5432', 'agent') ON CONFLICT DO NOTHING`,
  `INSERT INTO public.service_deps (org_id, service_id, depends_on_id, source, confirmed_at) VALUES
     ('${ORG}', '${GATEWAY}', '${DATABASE}', 'manual', '2026-01-01Z') ON CONFLICT DO NOTHING`,
  `INSERT INTO public.agents (org_id, id, name, token_hash, env_ids) VALUES
     ('${ORG}', '${AGENT}', 'demo-agent', ${hash('agent')}, ${list(PRODUCTION)}) ON CONFLICT DO NOTHING`,
  `INSERT INTO public.checks (org_id, id, service_id, kind, config, run_from) VALUES
     ('${ORG}', '${id(41)}', '${GATEWAY}', 'http', '{"method": "GET", "path": "/health", "expect": {"status": 200}}', '{fra,hel}'),
     ('${ORG}', '${id(42)}', '${DATABASE}', 'tcp', '{"host": "10.0.0.5", "port": 5432}', '{agent:${AGENT}}') ON CONFLICT DO NOTHING`,
];
const down = [`DELETE FROM public.orgs WHERE id = '${ORG}'`, `DELETE FROM public.users WHERE id IN ('${OWNER}', '${ENGINEER}')`];

const run = (statements) => async (queryInterface) => {
  refuseOutsideDevelopment(queryInterface.sequelize);
  await inTransaction(queryInterface, (q) =>
    withoutForce(q, TABLES, async () => {
      await refuseOtherCompanies(q);
      for (const statement of statements) await q(statement);
    }),
  );
};

module.exports = { up: run(up), down: run(down) };
