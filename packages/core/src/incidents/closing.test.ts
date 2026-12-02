import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideAgentOnline, decideOrphanClosures } from './closing.ts';
import { incident } from './fixtures.ts';
import { DAY_MS } from './types.ts';

const none: unknown = undefined;
const AT = 100 * DAY_MS;

const orphan = (over: Partial<Parameters<typeof decideOrphanClosures>[0]> = {}) =>
  decideOrphanClosures({ at: AT, orphanDays: 7, candidates: [], ackOnResolve: 'leave_null', ...over });
const candidate = (orphanedSince: number | null, over: Parameters<typeof incident>[0] = {}) => ({
  incident: incident(over),
  orphanedSince,
  lastRoundAt: 777,
});
const ids = (r: ReturnType<typeof orphan>) => (r.status === 'ok' ? r.closed.map((c) => c.incidentId) : r.field);

test('the janitor closes records of a removed check after 7 days, exactly, without a recovery message', () => {
  assert.deepEqual(ids(orphan({ candidates: [candidate(AT - 7 * DAY_MS)] })), ['inc-1']);
  assert.deepEqual(ids(orphan({ candidates: [candidate(AT - 7 * DAY_MS + 1)] })), []);
  const r = orphan({ candidates: [candidate(AT - 8 * DAY_MS, { escalateAt: 5 })] });
  const c = r.status === 'ok' ? r.closed[0] : undefined;
  assert.deepEqual(
    [c?.notifyRecovery, c?.patch, c?.expect, c?.events, c?.timers],
    [
      false,
      { status: 'resolved', resolvedAt: AT, escalateAt: null, closedRoundAt: 777 },
      { status: 'triggered' },
      [{ type: 'resolved', at: AT, actorId: null, data: { reason: 'orphaned', mttrMs: AT - 1_000_000 } }],
      [{ kind: 'cancel_all', incidentId: 'inc-1' }],
    ],
  );
});

test('the janitor skips existing checks, resolved records and unknown dates; a corrupt row is reported', () => {
  const list = [
    candidate(null, { id: 'a' }),
    candidate(NaN, { id: 'b' }),
    candidate(none as number, { id: 'c' }),
    candidate(0, { id: 'd', status: 'resolved' }),
    candidate(0, { id: 'e', status: none as 'triggered' }),
    candidate(0, { id: 'f', status: 'acknowledged' }),
  ];
  const r = orphan({ candidates: list });
  assert.deepEqual([ids(r), r.status === 'ok' && r.corruptIncidentIds], [['f'], ['e']]);
});

test('N11: invalid numbers close nothing, ack_on_resolve is validated and applied', () => {
  const candidates = [candidate(0)];
  for (const orphanDays of [0, -1, NaN, Infinity, none as number]) {
    assert.deepEqual(orphan({ candidates, orphanDays }), { status: 'invalid', field: 'orphanDays' });
  }
  assert.deepEqual(orphan({ candidates, at: NaN }), { status: 'invalid', field: 'at' });
  assert.deepEqual(orphan({ candidates, ackOnResolve: none as 'leave_null' }), { status: 'invalid', field: 'ackOnResolve' });
  const r = orphan({ candidates, ackOnResolve: 'set_resolved_at' });
  assert.equal(r.status === 'ok' && r.closed[0]?.patch.ackedAt, AT);
});

const params = { recoveryForMaintenance: false, ackOnResolve: 'leave_null' } as const;
const online = (over: Partial<Parameters<typeof decideAgentOnline>[0]> = {}) =>
  decideAgentOnline({ at: 5_000_000, agentId: 'ag-1', seenAt: 5_000_000, openIncidents: [], params, ...over });
const agentInc = (over: Parameters<typeof incident>[0] = {}) =>
  incident({ kind: 'agent_offline', rootCheckId: null, rootServiceId: null, agentId: 'ag-1', openedRoundAt: null, ...over });

test('the agent is back: its incidents close in every environment, idempotently, with per-record recovery', () => {
  const list = [
    agentInc({ id: 'a' }),
    agentInc({ id: 'b', envId: 'stage', maintenance: true }),
    agentInc({ id: 'c', status: 'resolved' }),
    agentInc({ id: 'd', agentId: 'ag-2' }),
    incident({ id: 'e', kind: 'check', agentId: 'ag-1' }),
  ];
  const r = online({ openIncidents: list });
  assert.deepEqual(r.status === 'ok' && r.closed.map((c) => [c.incidentId, c.notifyRecovery]), [['a', true], ['b', false]]); // prettier-ignore
  assert.equal(r.status === 'ok' && r.notifyRecovery, true);
  const first = r.status === 'ok' ? r.closed[0] : undefined;
  assert.deepEqual(first?.patch, { status: 'resolved', resolvedAt: 5_000_000, escalateAt: null, closedRoundAt: null });
  const empty = { status: 'ok', closed: [], notifyRecovery: false, corruptIncidentIds: [] };
  assert.deepEqual(online({ openIncidents: [agentInc({ status: 'resolved' })] }), empty);
  const muted = online({ openIncidents: [agentInc({ maintenance: true })] });
  assert.equal(muted.status === 'ok' && muted.notifyRecovery, false);
  const sent = online({
    openIncidents: [agentInc({ maintenance: true })],
    params: { ...params, recoveryForMaintenance: true },
  });
  assert.equal(sent.status === 'ok' && sent.notifyRecovery, true);
});

test('a late heartbeat from before the incident closes nothing; a corrupt row is reported', () => {
  const run = (seenAt: number) => {
    const r = online({ openIncidents: [agentInc({ startedAt: 4_000_000 })], seenAt });
    return r.status === 'ok' && r.closed.length;
  };
  assert.deepEqual([run(3_999_999), run(4_000_000)], [0, 1]);
  const r = online({ openIncidents: [agentInc({ status: none as 'triggered' })] });
  assert.deepEqual(r.status === 'ok' && [r.closed, r.corruptIncidentIds], [[], ['inc-1']]);
});

test('N11: the agent recovery validates its input', () => {
  const bad: [Partial<Parameters<typeof decideAgentOnline>[0]>, string][] = [
    [{ at: NaN }, 'at'],
    [{ seenAt: NaN }, 'seenAt'],
    [{ seenAt: none as number }, 'seenAt'],
    [{ params: { ...params, recoveryForMaintenance: none as boolean } }, 'params.recoveryForMaintenance'],
    [{ params: { ...params, ackOnResolve: none as 'leave_null' } }, 'params.ackOnResolve'],
  ];
  for (const [over, field] of bad)
    assert.deepEqual(online({ openIncidents: [agentInc()], ...over }), { status: 'invalid', field });
});
