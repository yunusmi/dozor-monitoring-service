import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_CHECKS_SQL, AGENT_LOCK_SQL, AGENT_MARK_OFFLINE_SQL, AGENT_NO_DATA_ERROR, AGENT_OFFLINE_TITLE, INTERIM_AGENT_PARAMS, agentLocation,
  agentNoDataPayload, agentOpenIncidentsSql,
} from './index.ts';

test('the title and the interim parameters are pinned (a change is a product decision)', () => {
  assert.equal(AGENT_OFFLINE_TITLE, 'Agent unavailable');
  assert.deepEqual({ ...INTERIM_AGENT_PARAMS }, { severity: 'warning', suppressWhen: 'all_services', recoveryForMaintenance: false, ackOnResolve: 'leave_null' });
  assert.ok(Object.isFrozen(INTERIM_AGENT_PARAMS));
});

test('the SQL text is pinned', () => {
  assert.equal(AGENT_LOCK_SQL, 'SELECT env_ids, last_seen_at, status FROM agents WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE');
  assert.equal(AGENT_MARK_OFFLINE_SQL, "UPDATE agents SET status = 'offline' WHERE org_id = $1 AND id = $2");
  assert.equal(
    AGENT_CHECKS_SQL,
    `SELECT c.id, c.service_id, se.env_id FROM checks c
   JOIN service_envs se ON se.org_id = c.org_id AND se.service_id = c.service_id AND se.enabled
   JOIN environments e ON e.org_id = se.org_id AND e.id = se.env_id AND e.archived_at IS NULL
  WHERE c.org_id = $1 AND $2 = ANY (c.run_from) AND se.env_id = ANY ($3::uuid[]) AND (c.env_ids IS NULL OR se.env_id = ANY (c.env_ids))
  ORDER BY c.id, se.env_id`,
  );
});

test('the open incidents query: the lock is added only when asked', () => {
  const plain = agentOpenIncidentsSql('id, status');
  assert.equal(plain, "SELECT id, status FROM incidents WHERE org_id = $1 AND agent_id = $2 AND kind = 'agent_offline' AND status <> 'resolved' ORDER BY id");
  assert.equal(agentOpenIncidentsSql('id, status', true), `${plain} FOR NO KEY UPDATE`);
});

test('the location and the no_data result', () => {
  assert.equal(agentLocation('a1'), 'agent:a1');
  assert.equal(AGENT_NO_DATA_ERROR, 'agent_offline');
  assert.deepEqual(agentNoDataPayload(), { v: 1, outcome: 'no_data', judges_target: false, subject: 'agent', code: 'agent_offline' });
  assert.notEqual(agentNoDataPayload(), agentNoDataPayload());
});
