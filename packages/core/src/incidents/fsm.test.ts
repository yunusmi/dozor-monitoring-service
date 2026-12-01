import assert from 'node:assert/strict';
import { test } from 'node:test';
import { incident } from './fixtures.ts';
import { acknowledge, resolve } from './fsm.ts';
import type { ResolveInput } from './fsm.ts';
import { isValidIncident } from './types.ts';
import type { Incident } from './types.ts';

const none: unknown = undefined;
const manual: ResolveInput = { at: 1_600_000, actorId: 'u1', reason: 'manual', ackOnResolve: 'leave_null', roundAt: 1_500_000 };
const error = (code: string, action: string, from: string, field: string | null = null) => ({
  kind: 'error',
  error: { code, action, from, field },
});

test('ack: the whole decision - patch, event, timers; it depends on the status alone (N9)', () => {
  const i = incident({ escalateAt: 5 });
  assert.deepEqual(acknowledge(i, { at: 1_300_000, actorId: 'u1' }), {
    kind: 'changed',
    incidentId: 'inc-1',
    incident: { ...i, status: 'acknowledged', ackedAt: 1_300_000, ackedBy: 'u1', escalateAt: null },
    patch: { status: 'acknowledged', ackedAt: 1_300_000, ackedBy: 'u1', escalateAt: null },
    expect: { status: 'triggered' },
    events: [{ type: 'acked', at: 1_300_000, actorId: 'u1', data: { mttaMs: 300_000 } }],
    timers: [{ kind: 'cancel_all', incidentId: 'inc-1' }],
    notify: false,
  });
});

test('ack is idempotent: a repeat is no change and keeps the first ack', () => {
  const acked = incident({ status: 'acknowledged', ackedAt: 2_000_000, ackedBy: 'u1' });
  assert.deepEqual(acknowledge(acked, { at: 3_000_000, actorId: 'u2' }), {
    kind: 'no_change',
    incident: acked,
    reason: 'already_applied',
  });
});

test('ack of a resolved incident is a typed illegal transition; bad input names the field', () => {
  const done = incident({ status: 'resolved', resolvedAt: 5 });
  assert.deepEqual(acknowledge(done, { at: 9, actorId: 'u1' }), error('illegal_transition', 'ack', 'resolved'));
  for (const at of [NaN, Infinity, none as number]) {
    assert.deepEqual(acknowledge(incident(), { at, actorId: 'u' }), error('invalid_input', 'ack', 'triggered', 'at'));
  }
  for (const actorId of ['', none as string]) {
    assert.deepEqual(acknowledge(incident(), { at: 1, actorId }), error('invalid_input', 'ack', 'triggered', 'actorId'));
  }
  const broken = incident({ escalateAt: NaN });
  assert.deepEqual(acknowledge(broken, { at: 1, actorId: 'u' }), error('invalid_input', 'ack', 'triggered', 'incident'));
});

test('durations are never negative when the clocks of two hosts disagree', () => {
  const a = acknowledge(incident(), { at: 999_000, actorId: 'u1' });
  assert.deepEqual(a.kind === 'changed' && a.events[0]?.data, { mttaMs: 0 });
  const r = resolve(incident(), { ...manual, at: 999_000 });
  assert.deepEqual(r.kind === 'changed' && r.events[0]?.data, { reason: 'manual', mttrMs: 0 });
});

test('resolve from triggered: the whole decision, acked_at stays empty with leave_null', () => {
  const i = incident({ escalateAt: 7 });
  const patch = { status: 'resolved', resolvedAt: 1_600_000, escalateAt: null, closedRoundAt: 1_500_000 } as const;
  assert.deepEqual(resolve(i, manual), {
    kind: 'changed',
    incidentId: 'inc-1',
    incident: { ...i, ...patch },
    patch,
    expect: { status: 'triggered' },
    events: [{ type: 'resolved', at: 1_600_000, actorId: 'u1', data: { reason: 'manual', mttrMs: 600_000 } }],
    timers: [{ kind: 'cancel_all', incidentId: 'inc-1' }],
    notify: false,
  });
});

test('resolve of a triggered incident can set acked_at (parameter), an acknowledged one keeps its own', () => {
  const set = resolve(incident(), { ...manual, ackOnResolve: 'set_resolved_at' });
  assert.equal(set.kind === 'changed' && set.patch.ackedAt, 1_600_000);
  const acked = incident({ status: 'acknowledged', ackedAt: 1_100_000 });
  const keep = resolve(acked, { ...manual, ackOnResolve: 'set_resolved_at' });
  assert.equal(keep.kind === 'changed' && 'ackedAt' in keep.patch, false);
  assert.deepEqual(keep.kind === 'changed' && keep.expect, { status: 'acknowledged' });
});

test('resolve is idempotent and validates every input', () => {
  const done = incident({ status: 'resolved', resolvedAt: 7 });
  assert.deepEqual(resolve(done, manual), { kind: 'no_change', incident: done, reason: 'already_applied' });
  const bad: [Partial<ResolveInput>, string][] = [
    [{ at: Infinity }, 'at'],
    [{ at: none as number }, 'at'],
    [{ reason: none as 'auto' }, 'reason'],
    [{ actorId: null }, 'actorId'],
    [{ actorId: '' }, 'actorId'],
    [{ reason: 'auto', actorId: none as null }, 'actorId'],
    [{ ackOnResolve: none as 'leave_null' }, 'ackOnResolve'],
    [{ roundAt: NaN }, 'roundAt'],
    [{ roundAt: none as null }, 'roundAt'],
  ];
  for (const [over, field] of bad) {
    assert.deepEqual(resolve(incident(), { ...manual, ...over }), error('invalid_input', 'resolve', 'triggered', field));
  }
  assert.equal(resolve(incident(), { ...manual, reason: 'auto', actorId: null, roundAt: null }).kind, 'changed');
  assert.equal(resolve(incident(), { ...manual, reason: 'orphaned', actorId: null }).kind, 'changed');
  const broken = resolve(incident({ startedAt: NaN }), manual);
  assert.equal(broken.kind === 'error' && broken.error.field, 'incident');
});

test('N11: a row with a missing column, a NaN or an unknown value is not an incident', () => {
  assert.equal(isValidIncident(incident()), true);
  const all = incident({ groupedInto: 'r', escalateAt: 1, lastNotifiedAt: null, lastAlertAt: null, openedRoundAt: null });
  assert.equal(isValidIncident(all), true);
  const bad: Partial<Record<keyof Incident, readonly unknown[]>> = {
    id: ['', none],
    kind: ['x', none],
    severity: ['x', none],
    status: ['x', none],
    startedAt: [NaN, null, none],
    lastNotifiedAt: [NaN, none],
    lastAlertAt: [NaN, none],
    escalateAt: [NaN, none],
    openedRoundAt: [NaN, none],
    escalationLevel: [-1, 0.5, NaN, null, none],
    maintenance: [null, none],
    groupedInto: ['', none],
  };
  for (const [key, values] of Object.entries(bad)) {
    for (const v of values) assert.equal(isValidIncident(incident({ [key]: v })), false, `${key} = ${String(v)}`);
  }
});
