'use strict';
// The environments a person reaches, read in the scope of the account (T-374, owner answer to Q-46: GET /me/orgs lists the companies of
// the user with role, env_scope and environments). In the account scope (app.user_id set, app.org_id not) the policies `own_read` of
// memberships and orgs already show the own memberships and their companies; this adds the same for environments, limited to what the
// membership reaches: every environment of the company for scope_kind 'all', only the listed ones for 'list' (an empty list: none).
// Archived environments are left out by the API (archived_at IS NULL), as the tenant routes do. Nothing else changes: the tenant policy
// stays, and inside a company scope (app.org_id set) this policy grants nothing. SELECT only (the grant of 0001-02); no write.
//
// Deploy order: this migration, then the API (GET /me/orgs without it answers every company without environments). The code of before
// never reads environments without app.org_id, so it works on the new schema. Rollback: the API of before first, then down (it drops the
// policy; GET /me/orgs of T-374 would then answer the companies without environments).
const { ORG, USER, migration, policy } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    policy(
      'environments',
      'own_read',
      'SELECT',
      `${ORG} IS NULL AND EXISTS (SELECT 1 FROM public.memberships m WHERE m.org_id = environments.org_id AND m.user_id = ${USER} AND (m.scope_kind = 'all' OR environments.id = ANY (m.env_scope)))`,
    ),
  ],
  down: ['DROP POLICY own_read ON public.environments;'],
});
