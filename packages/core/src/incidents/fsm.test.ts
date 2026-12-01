import assert from "node:assert/strict";
import { test } from "node:test";
import { acknowledge, escalate, resolve } from "./fsm.ts";
import { incident } from "./fixtures.ts";

test("ack: triggered -> acknowledged, cancels all timers, MTTA in the event", () => {
  const r = acknowledge(incident({ escalateAt: 5 }), { at: 1_300_000, actorId: "u1" });
  assert.equal(r.kind, "changed");
  if (r.kind !== "changed") return;
  assert.equal(r.incident.status, "acknowledged");
  assert.equal(r.incident.ackedBy, "u1");
  assert.equal(r.incident.escalateAt, null);
  assert.equal(r.incident.startedAt, 1_000_000);
  assert.deepEqual(r.timers, [{ kind: "cancel_all", incidentId: "inc-1" }]);
  assert.equal(r.events[0]?.type, "acked");
  assert.equal(r.events[0]?.data["mttaMs"], 300_000);
});

test("ack is idempotent: a repeat is no change and keeps the first ack", () => {
  const first = acknowledge(incident(), { at: 2_000_000, actorId: "u1" });
  assert.equal(first.kind, "changed");
  if (first.kind !== "changed") return;
  const again = acknowledge(first.incident, { at: 3_000_000, actorId: "u2" });
  assert.equal(again.kind, "no_change");
  if (again.kind === "no_change") assert.equal(again.incident.ackedBy, "u1");
});

test("ack of a resolved incident is a typed illegal transition", () => {
  const r = acknowledge(incident({ status: "resolved", resolvedAt: 5 }), { at: 9, actorId: "u1" });
  assert.deepEqual(r, { kind: "error", error: { code: "illegal_transition", action: "ack", from: "resolved" } });
});

test("resolve: from triggered and from acknowledged, MTTR in the event, timers cancelled", () => {
  for (const status of ["triggered", "acknowledged"] as const) {
    const r = resolve(incident({ status }), { at: 1_600_000, actorId: "u1", reason: "manual" });
    assert.equal(r.kind, "changed");
    if (r.kind !== "changed") continue;
    assert.equal(r.incident.status, "resolved");
    assert.equal(r.incident.resolvedAt, 1_600_000);
    assert.deepEqual(r.timers, [{ kind: "cancel_all", incidentId: "inc-1" }]);
    assert.equal(r.events[0]?.data["mttrMs"], 600_000);
    assert.equal(r.events[0]?.data["reason"], "manual");
  }
});

test("resolve is idempotent", () => {
  const r = resolve(incident({ status: "resolved", resolvedAt: 7 }), { at: 99, actorId: null, reason: "auto" });
  assert.equal(r.kind, "no_change");
});

test("escalate sets the flag in the decision and schedules the next level", () => {
  const r = escalate(incident(), { at: 1_300_000, level: 2, nextEscalateAt: 1_900_000 });
  assert.equal(r.kind, "changed");
  if (r.kind !== "changed") return;
  assert.equal(r.incident.escalated, true);
  assert.equal(r.incident.status, "triggered");
  assert.equal(r.incident.escalateAt, 1_900_000);
  assert.deepEqual(r.timers, [{ kind: "schedule", incidentId: "inc-1", name: "escalate", at: 1_900_000 }]);
  assert.equal(r.events[0]?.type, "escalated");
});

test("escalate at the last level schedules nothing", () => {
  const r = escalate(incident(), { at: 1, level: 3, nextEscalateAt: null });
  assert.equal(r.kind, "changed");
  if (r.kind === "changed") assert.deepEqual(r.timers, []);
});

test("escalate after ack or resolve is illegal (a late timer must not escalate)", () => {
  for (const status of ["acknowledged", "resolved"] as const) {
    const r = escalate(incident({ status }), { at: 1, level: 2, nextEscalateAt: null });
    assert.deepEqual(r, { kind: "error", error: { code: "illegal_transition", action: "escalate", from: status } });
  }
});
