import assert from "node:assert/strict";
import { test } from "node:test";
import { acknowledge, escalate, resolve } from "./fsm.ts";
import type { EscalateParams } from "./fsm.ts";
import { incident } from "./fixtures.ts";
import { expectOf } from "./types.ts";

const ep: EscalateParams = { escalateWhenAcknowledged: "ignore", muteExistingDuringWindow: true };
const esc = (over: Parameters<typeof incident>[0], input: Partial<Parameters<typeof escalate>[1]> = {}, params = ep) =>
  escalate(incident({ escalateAt: 1_300_000, ...over }), {
    at: 1_300_000,
    level: 1,
    nextEscalateAt: 1_900_000,
    actorId: null,
    suppressedNow: false,
    params,
    ...input,
  });

test("ack: the whole decision - patch, event, timers, precondition", () => {
  const i = incident({ escalateAt: 5 });
  const r = acknowledge(i, { at: 1_300_000, actorId: "u1" });
  assert.deepEqual(r, {
    kind: "changed",
    incident: { ...i, status: "acknowledged", ackedAt: 1_300_000, ackedBy: "u1", escalateAt: null },
    patch: { status: "acknowledged", ackedAt: 1_300_000, ackedBy: "u1", escalateAt: null },
    expect: { status: "triggered", escalationLevel: 0, escalateAt: 5, lastNotifiedAt: 1_000_000 },
    events: [{ type: "acked", at: 1_300_000, actorId: "u1", data: { mttaMs: 300_000 } }],
    timers: [{ kind: "cancel_all", incidentId: "inc-1" }],
    notify: false,
  });
});

test("ack is idempotent: a repeat is no change and keeps the first ack", () => {
  const first = acknowledge(incident(), { at: 2_000_000, actorId: "u1" });
  assert.equal(first.kind, "changed");
  if (first.kind !== "changed") return;
  const again = acknowledge(first.incident, { at: 3_000_000, actorId: "u2" });
  assert.deepEqual(again, { kind: "no_change", incident: first.incident, reason: "already_applied" });
  assert.equal(first.incident.ackedBy, "u1");
});

test("ack of a resolved incident is a typed illegal transition; bad input is a typed error", () => {
  const done = incident({ status: "resolved", resolvedAt: 5 });
  assert.deepEqual(acknowledge(done, { at: 9, actorId: "u1" }), {
    kind: "error",
    error: { code: "illegal_transition", action: "ack", from: "resolved" },
  });
  for (const bad of [{ at: NaN, actorId: "u" }, { at: 1, actorId: "" }]) {
    assert.deepEqual(acknowledge(incident(), bad), { kind: "error", error: { code: "invalid_input", action: "ack", from: "triggered" } });
  }
});

test("resolve from triggered: whole decision, acked_at stays empty with leave_null", () => {
  const i = incident();
  const r = resolve(i, { at: 1_600_000, actorId: "u1", reason: "manual", ackOnResolve: "leave_null" });
  assert.deepEqual(r, {
    kind: "changed",
    incident: { ...i, status: "resolved", resolvedAt: 1_600_000, escalateAt: null },
    patch: { status: "resolved", resolvedAt: 1_600_000, escalateAt: null },
    expect: expectOf(i),
    events: [{ type: "resolved", at: 1_600_000, actorId: "u1", data: { reason: "manual", mttrMs: 600_000 } }],
    timers: [{ kind: "cancel_all", incidentId: "inc-1" }],
    notify: false,
  });
});

test("resolve of a triggered incident can set acked_at (parameter), an acknowledged one keeps its own", () => {
  const set = resolve(incident(), { at: 1_600_000, actorId: null, reason: "auto", ackOnResolve: "set_resolved_at" });
  assert.equal(set.kind === "changed" && set.patch.ackedAt, 1_600_000);
  const keep = resolve(incident({ status: "acknowledged", ackedAt: 1_100_000 }), { at: 1_600_000, actorId: null, reason: "auto", ackOnResolve: "set_resolved_at" });
  assert.deepEqual(keep.kind === "changed" && keep.patch, { status: "resolved", resolvedAt: 1_600_000, escalateAt: null });
});

test("resolve is idempotent and validates input", () => {
  const done = incident({ status: "resolved", resolvedAt: 7 });
  assert.deepEqual(resolve(done, { at: 99, actorId: null, reason: "auto", ackOnResolve: "leave_null" }), { kind: "no_change", incident: done, reason: "already_applied" });
  const bad = resolve(incident(), { at: Infinity, actorId: null, reason: "auto", ackOnResolve: "leave_null" });
  assert.equal(bad.kind === "error" && bad.error.code, "invalid_input");
});

test("escalate: whole decision - flag, level, notified time, cancel + schedule, notify", () => {
  const i = incident({ escalateAt: 1_300_000 });
  const r = escalate(i, { at: 1_300_000, level: 1, nextEscalateAt: 1_900_000, actorId: "sys", suppressedNow: false, params: ep });
  assert.deepEqual(r, {
    kind: "changed",
    incident: { ...i, escalated: true, escalationLevel: 1, escalateAt: 1_900_000, lastNotifiedAt: 1_300_000 },
    patch: { escalated: true, escalationLevel: 1, escalateAt: 1_900_000, lastNotifiedAt: 1_300_000 },
    expect: { status: "triggered", escalationLevel: 0, escalateAt: 1_300_000, lastNotifiedAt: 1_000_000 },
    events: [
      { type: "escalated", at: 1_300_000, actorId: "sys", data: { level: 1 } },
      { type: "notified", at: 1_300_000, actorId: null, data: { reason: "escalation", level: 1 } },
    ],
    timers: [
      { kind: "cancel", incidentId: "inc-1", name: "escalate" },
      { kind: "schedule", incidentId: "inc-1", name: "escalate", at: 1_900_000 },
    ],
    notify: true,
  });
});

test("escalate at the last level cancels the timer and schedules nothing", () => {
  const r = esc({}, { nextEscalateAt: null });
  assert.deepEqual(r.kind === "changed" && r.timers, [{ kind: "cancel", incidentId: "inc-1", name: "escalate" }]);
  assert.equal(r.kind === "changed" && r.patch.escalateAt, null);
});

test("escalate redelivery: the level is already reached -> no change", () => {
  const first = esc({});
  assert.equal(first.kind, "changed");
  if (first.kind !== "changed") return;
  const again = escalate(first.incident, { at: 1_400_000, level: 1, nextEscalateAt: 2_000_000, actorId: null, suppressedNow: false, params: ep });
  assert.deepEqual(again, { kind: "no_change", incident: first.incident, reason: "already_applied" });
});

test("escalate: a skipped level and a timer that is not due are typed errors", () => {
  assert.deepEqual(esc({}, { level: 2 }), { kind: "error", error: { code: "level_mismatch", action: "escalate", from: "triggered" } });
  assert.deepEqual(esc({}, { at: 1_299_999 }), { kind: "error", error: { code: "not_due", action: "escalate", from: "triggered" } });
  assert.deepEqual(esc({ escalateAt: null }), { kind: "error", error: { code: "not_due", action: "escalate", from: "triggered" } });
});

test("escalate: resolved is illegal, bad numbers are invalid input", () => {
  const r = esc({ status: "resolved" });
  assert.deepEqual(r, { kind: "error", error: { code: "illegal_transition", action: "escalate", from: "resolved" } });
  for (const bad of [{ level: 0 }, { level: NaN }, { at: NaN }, { nextEscalateAt: 1_300_000 }]) {
    const e = esc({}, bad);
    assert.equal(e.kind === "error" && e.error.code, "invalid_input");
  }
});

test("escalate after ack: ignored or allowed by the parameter", () => {
  const acked = { status: "acknowledged" as const, escalateAt: null };
  assert.deepEqual(esc(acked), { kind: "no_change", incident: incident({ ...acked, escalateAt: null }), reason: "acknowledged" });
  const allowed = esc(acked, {}, { ...ep, escalateWhenAcknowledged: "allow" });
  assert.equal(allowed.kind === "changed" && allowed.incident.status, "acknowledged");
  assert.equal(allowed.kind === "changed" && allowed.incident.escalationLevel, 1);
});

test("escalate during maintenance: the label always mutes, a window mutes by parameter", () => {
  const label = incident({ maintenance: true, escalateAt: 1_300_000 });
  assert.deepEqual(esc({ maintenance: true }), { kind: "no_change", incident: label, reason: "muted" });
  const win = incident({ escalateAt: 1_300_000 });
  assert.deepEqual(esc({}, { suppressedNow: true }), { kind: "no_change", incident: win, reason: "muted" });
  const open = esc({}, { suppressedNow: true }, { ...ep, muteExistingDuringWindow: false });
  assert.equal(open.kind, "changed");
});
