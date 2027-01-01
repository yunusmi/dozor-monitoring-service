import { createHash, randomBytes } from 'node:crypto';
import type { PolicySnapshot, Target } from '@dozor/core/oncall';
import type { Sequelize } from 'sequelize';
import type { Area, CompanyIds, Query } from '../../client/area.ts';
import { uuidv7 } from '../../client/uuid.ts';
import { access } from './access.ts';
import { defineOpsModels } from './index.ts';
import { migrations, recorded } from './recorded.ts';
import { insertResults } from './results.ts';
import { COLUMN_VALUES, FILLED_BY_DATABASE } from './values.ts';

const json = (value: unknown): string => JSON.stringify(value);

/** A copy of a policy as core/oncall snapshotPolicy makes it when an incident opens (Q-56 A): one level, its targets, the pause (Q-19). */
export const policySnapshot = (policyId: string, targets: readonly Target[], repeatPauseMin = 15): PolicySnapshot => ({
  policyId,
  version: 1,
  repeatTimes: 1,
  repeatPauseMin,
  levels: [{ delayMin: 0, targets }],
});

/**
 * What an incident stores when no policy matches it: when nobody is on call the alert goes to the company admins (Q-40), so the copy is
 * one level with the admins as targets, under the fixed id `admins`; policy_id stays null. The column is never empty: core/oncall
 * readSnapshot refuses `{}`. A proposal of T-023 for T-050, which builds it.
 */
export const adminsSnapshot = (adminIds: readonly string[]): PolicySnapshot => ({
  policyId: 'admins',
  version: 1,
  repeatTimes: 0,
  repeatPauseMin: 15,
  levels: [{ delayMin: 0, targets: adminIds.map((userId): Target => ({ type: 'user', userId })) }],
});

/** At least one row in every tenant table of the area, for the isolation and model tests. Small and bounded. */
async function companyRows(query: Query, ids: CompanyIds): Promise<void> {
  const { orgId, userId, envId, serviceId, checkId, agentId } = ids;
  const now = new Date();
  const later = new Date(now.getTime() + 3_600_000);
  const run = (sql: string, values: readonly unknown[]): Promise<unknown> => query(sql, values);

  // results and rounds
  await run('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [orgId, checkId, now]);
  await run(
    'INSERT INTO check_rounds (org_id, check_id, env_id, at, deadline_at, expected, verdict) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [orgId, checkId, envId, now, later, json([{ location: 'fra', source: 'cloud', offline: false }]), 'ok'],
  );
  await run('INSERT INTO round_cursors (org_id, check_id, env_id, last_round_at) VALUES ($1, $2, $3, $4)', [orgId, checkId, envId, now]);
  await run('INSERT INTO heartbeat_runs (org_id, id, check_id, event) VALUES ($1, $2, $3, $4)', [orgId, uuidv7(), checkId, 'ping']);
  await insertResults(query, orgId, [
    { time: now, checkId, envId, location: 'fra', roundAt: now, outcome: 'ok', latencyMs: 120, status: 200, error: null, payload: { size: 1 } },
  ]);

  // on-call
  await run('INSERT INTO oncall_vacations (org_id, id, user_id, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5)', [orgId, uuidv7(), userId, now, later]);
  const scheduleId = uuidv7();
  const policyId = uuidv7();
  await run(
    `INSERT INTO schedules (org_id, id, name, team, timezone, handoff_dow, handoff_time, anchor_date, same_person_both_layers)
     VALUES ($1, $2, 'Primary', 'core', 'Europe/Berlin', 1, '10:00', '2026-01-05', false)`,
    [orgId, scheduleId],
  );
  await run(
    `INSERT INTO schedule_layers (org_id, id, schedule_id, kind, rotation_days, members, offset_days, restrictions)
     VALUES ($1, $2, $3, 'primary', 7, $4, 0, $5)`,
    [orgId, uuidv7(), scheduleId, [userId], json([{ type: 'critical_only', from: '22:00', to: '08:00' }])],
  );
  await run(
    `INSERT INTO schedule_overrides (org_id, id, schedule_id, kind, user_id, starts_at, ends_at, created_by, swap_id)
     VALUES ($1, $2, $3, 'manual', $4, $5, $6, $4, NULL)`,
    [orgId, uuidv7(), scheduleId, userId, now, later],
  );
  await run(
    `INSERT INTO swap_requests (org_id, id, schedule_id, from_user_id, to_user_id, starts_at, ends_at) VALUES ($1, $2, $3, $4, $4, $5, $6)`,
    [orgId, uuidv7(), scheduleId, userId, now, later],
  );
  await run(
    `INSERT INTO escalation_policies (org_id, id, name, repeat_times, repeat_pause_min, version) VALUES ($1, $2, 'Default', 1, 5, 1)`,
    [orgId, policyId],
  );
  await run(`INSERT INTO policy_steps (org_id, id, policy_id, position, delay_min, targets) VALUES ($1, $2, $3, 0, 5, $4)`, [
    orgId,
    uuidv7(),
    policyId,
    json([{ type: 'schedule', scheduleId, layer: 'primary' }]),
  ]);
  await run(`INSERT INTO policy_bindings (org_id, id, policy_id, service_id, check_kind, severity) VALUES ($1, $2, $3, $4, 'http', 'critical')`, [
    orgId,
    uuidv7(),
    policyId,
    serviceId,
  ]);

  // incidents
  const incidentId = uuidv7();
  await run(
    `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, title, started_at, policy_id,
       escalation_policy_snapshot, escalation_plan_base, opened_round_at, escalate_at, last_step_at, last_notified_at)
     VALUES ($1, $2, 1, 'check', $3, $4, $5, 'critical', 'gateway is down', $6, $7, $9, 0, $6, $8, $6, $6)`,
    [orgId, incidentId, envId, checkId, serviceId, now, policyId, later, json(policySnapshot(policyId, [{ type: 'schedule', scheduleId, layer: 'primary' }], 5))],
  );
  await run(
    `INSERT INTO incidents (org_id, id, number, kind, env_id, agent_id, severity, title, started_at, status, acked_at, acked_by,
       escalation_policy_snapshot)
     VALUES ($1, $2, 2, 'agent_offline', $3, $4, 'warning', 'agent-1 is offline', $5, 'acknowledged', $5, $6, $7)`,
    [orgId, uuidv7(), envId, agentId, now, userId, json(adminsSnapshot([userId]))],
  );
  await run(
    `INSERT INTO incident_alerts (org_id, incident_id, check_id, first_at, last_at, count, wake) VALUES ($1, $2, $3, $4, $4, 1, 'owed')`,
    [orgId, incidentId, checkId, now],
  );
  await run(`INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $2, $3, 'opened', NULL, $4)`, [
    orgId,
    uuidv7(),
    incidentId,
    json({ round: 1 }),
  ]);
  await run(`INSERT INTO postmortems (org_id, id, incident_id, body, tasks) VALUES ($1, $2, $3, $4, $5)`, [
    orgId,
    uuidv7(),
    incidentId,
    json({ summary: 'Demo' }),
    json([{ title: 'Add a check' }]),
  ]);
  await run(
    `INSERT INTO maintenance_windows (org_id, id, title, starts_at, ends_at, service_ids, message, suppress_alerts, repeat)
     VALUES ($1, $2, 'Upgrade', $3, $4, $5, 'Planned works', true, NULL)`,
    [orgId, uuidv7(), now, later, [serviceId]],
  );
  await run(
    `INSERT INTO ack_tokens (org_id, id, incident_id, user_id, token_hash, actions, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [orgId, uuidv7(), incidentId, userId, randomBytes(32), ['ACK', 'SNOOZE'], later],
  );

  // notifications
  const channelId = uuidv7();
  await run(`INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'telegram', 'On call', $3)`, [
    orgId,
    channelId,
    json({ chat_id: '-100123', bot_token: { secret: 'telegram-bot' } }),
  ]);
  await run(`INSERT INTO routes (org_id, event, channel_id) VALUES ($1, 'critical', $2)`, [orgId, channelId]);
  // the X8 banner of that channel (T-300)
  await run(`INSERT INTO telegram_chat_problems (org_id, channel_id, problem, since, last_seen_at) VALUES ($1, $2, 'bot_removed', $3, $3)`, [
    orgId,
    channelId,
    now,
  ]);
  await run(`INSERT INTO message_templates (org_id, event, channel, body) VALUES ($1, 'critical', 'telegram', 'Down: {{title}}')`, [orgId]);
  await run(`INSERT INTO user_rules (org_id, user_id, severity, steps, quiet_hours, only_on_shift) VALUES ($1, $2, 'critical', $3, $4, true)`, [
    orgId,
    userId,
    json([{ channel: 'push', delay_s: 0 }]),
    json({ from: '23:00', to: '07:00' }),
  ]);
  await run(`INSERT INTO outbox (org_id, kind, payload, due_at) VALUES ($1, 'notify', $2, $3)`, [orgId, json({ incident_id: incidentId }), now]);

  // status pages, SLO, deploys
  const pageId = uuidv7();
  const componentId = uuidv7();
  await run(`INSERT INTO status_pages (org_id, id, name, slug, custom_domain, options) VALUES ($1, $2, 'Status', $3, NULL, $4)`, [
    orgId,
    pageId,
    `page-${orgId.replaceAll('-', '').slice(0, 30)}`,
    json({ theme: 'light' }),
  ]);
  await run(`INSERT INTO status_components (org_id, id, page_id, name, position, service_ids) VALUES ($1, $2, $3, 'API', 0, $4)`, [
    orgId,
    componentId,
    pageId,
    [serviceId],
  ]);
  await run(`INSERT INTO status_updates (org_id, id, page_id, incident_id, state, message) VALUES ($1, $2, $3, $4, 'investigating', 'Looking')`, [
    orgId,
    uuidv7(),
    pageId,
    incidentId,
  ]);
  const subscriberId = uuidv7();
  await run(
    `INSERT INTO subscribers (org_id, id, page_id, type, value, component_ids, confirmed_at) VALUES ($1, $2, $3, 'email', 'reader@example.invalid', $4, $5)`,
    [orgId, subscriberId, pageId, [componentId], now],
  );
  // T-270: the hash of an unsubscribe link (random here, as the hash of a token is)
  await run('INSERT INTO unsubscribe_links (org_id, subscriber_id, link_hash) VALUES ($1, $2, $3)', [orgId, subscriberId, createHash('sha256').update(randomBytes(32)).digest()]);
  await run(`INSERT INTO slos (org_id, id, name, service_ids, sli, target) VALUES ($1, $2, 'API availability', $3, $4, 99.9)`, [
    orgId,
    uuidv7(),
    [serviceId],
    json({ kind: 'availability', check_ids: [checkId] }),
  ]);
  await run(`INSERT INTO deploys (org_id, id, env_id, service_id, version, deployed_by, source) VALUES ($1, $2, $3, $4, '1.2.3', 'ci-bot', 'ci')`, [
    orgId,
    uuidv7(),
    envId,
    serviceId,
  ]);

  // alert rules, digest, snoozes, once-only sends (T-310)
  await run('INSERT INTO alert_rules (org_id, defaults) VALUES ($1, $2)', [orgId, json({ flapping: { failures: 3 } })]);
  await run('INSERT INTO alert_rule_overrides (org_id, env_id, rules) VALUES ($1, $2, $3)', [orgId, envId, json({ flapping: { failures: 2 } })]);
  await run(
    `INSERT INTO digest_settings (org_id, enabled, send_time, timezone, sections, enabled_at) VALUES ($1, true, '09:00', 'Europe/Berlin', $2, $3)`,
    [orgId, ['incidents', 'uptime'], now],
  );
  await run('INSERT INTO incident_snoozes (org_id, incident_id, user_id, until) VALUES ($1, $2, $3, $4)', [orgId, incidentId, userId, later]);
  // who was paged (T-380)
  await run('INSERT INTO incident_pages (org_id, incident_id, user_id, message_id, at) VALUES ($1, $2, $3, 1, $4)', [orgId, incidentId, userId, now]);
  await run(`INSERT INTO scheduled_sends (org_id, kind, key) VALUES ($1, 'digest', '2026-12-09')`, [orgId]);
  await run(`INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'realtime', $2)`, [
    orgId,
    json({ v: 1, event: { type: 'incident.opened', data: { id: incidentId } }, env_id: envId }),
  ]);

  // what the agent found (T-252)
  await run('UPDATE agents SET discovered_at = $3, discovery_connected_at = $3 WHERE org_id = $1 AND id = $2', [orgId, agentId, now]);
  await run(`INSERT INTO agent_discoveries (org_id, agent_id, kind, host, port, seen_at) VALUES ($1, $2, 'postgres', '10.0.0.5', 5432, $3)`, [
    orgId,
    agentId,
    now,
  ]);
}

/** A row in every account table of the area. */
async function accountRows(query: Query, userId: string): Promise<void> {
  await query(`INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'email', 'person@example.invalid', $3)`, [
    userId,
    uuidv7(),
    new Date(),
  ]);
  const pushToken = `apns-${randomBytes(16).toString('hex')}`;
  await query(`INSERT INTO devices (user_id, id, platform, push_token, critical_allowed) VALUES ($1, $2, 'ios', $3, true)`, [userId, uuidv7(), pushToken]);
  // A claim of the own token (T-314). The API never leaves one behind; the isolation tests need a row.
  await query('INSERT INTO device_claims (user_id, token_hash) VALUES ($1, $2)', [userId, createHash('sha256').update(pushToken, 'utf8').digest()]);
  // A claim of a Telegram id nobody has linked (T-371). The API never leaves one behind either; the isolation tests need a row.
  await query('INSERT INTO telegram_claims (user_id, telegram_id) VALUES ($1, $2)', [userId, String(9_000_000_000_000 + randomBytes(4).readUInt32BE(0))]);
}

export const area: Area = {
  access,
  recorded,
  migrations,
  columnValues: COLUMN_VALUES,
  filledByDatabase: FILLED_BY_DATABASE,
  defineModels: (sequelize: Sequelize) => {
    const own = Object.keys(defineOpsModels(sequelize));
    return Object.fromEntries(Object.entries(sequelize.models).filter(([name]) => own.includes(name)));
  },
  fixture: { company: companyRows, account: accountRows },
};
