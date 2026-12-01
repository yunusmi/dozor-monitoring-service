import assert from "node:assert/strict";
import { test } from "node:test";
import { incident } from "./fixtures.ts";
import { decideMaintenanceLift, isSuppressedByMaintenance, isSuppressedForServices } from "./maintenance.ts";
import type { LiftParams, MaintenanceWindow } from "./maintenance.ts";
import { expectOf } from "./types.ts";

const AT = 5_000_000;
const lp: LiftParams = { onWindowEnd: "lift_and_notify", escalationDelayMs: 300_000 };
const w = (over: Partial<MaintenanceWindow> = {}): MaintenanceWindow => ({ startsAt: AT - 10, endsAt: AT + 10, serviceIds: ["svc-1"], suppressAlerts: true, ...over });

const lift = (over: Partial<Parameters<typeof decideMaintenanceLift>[0]> = {}) =>
  decideMaintenanceLift({
    at: AT,
    incident: incident({ maintenance: true, lastNotifiedAt: null }),
    stillFailing: true,
    windows: [],
    serviceIds: ["svc-1"],
    suppressWhen: "all_services",
    params: lp,
    ...over,
  });

test("C2: after the window ends the label is lifted, the incident notifies and escalation is scheduled", () => {
  const i = incident({ maintenance: true, lastNotifiedAt: null });
  assert.deepEqual(lift(), {
    kind: "changed",
    incident: { ...i, maintenance: false, lastNotifiedAt: AT, escalateAt: AT + 300_000 },
    patch: { maintenance: false, lastNotifiedAt: AT, escalateAt: AT + 300_000 },
    expect: expectOf(i),
    events: [
      { type: "note", at: AT, actorId: null, data: { kind: "maintenance_lifted" } },
      { type: "notified", at: AT, actorId: null, data: { reason: "maintenance_ended" } },
    ],
    timers: [{ kind: "schedule", incidentId: "inc-1", name: "escalate", at: AT + 300_000 }],
    notify: true,
  });
});

test("C2: without an escalation policy only the notification happens", () => {
  const r = lift({ params: { ...lp, escalationDelayMs: null } });
  assert.deepEqual(r.kind === "changed" && [r.patch, r.timers], [{ maintenance: false, lastNotifiedAt: AT }, []]);
});

test("C2: an acknowledged incident loses the label but nobody is woken", () => {
  const r = lift({ incident: incident({ maintenance: true, status: "acknowledged", ackedAt: 1 }) });
  assert.deepEqual(r.kind === "changed" && [r.patch, r.events.map((e) => e.type), r.timers, r.notify], [{ maintenance: false }, ["note"], [], false]);
});

test("C2: nothing happens inside the window, when the check is healthy again, or by policy", () => {
  const i = incident({ maintenance: true, lastNotifiedAt: null });
  assert.deepEqual(lift({ windows: [w()] }), { kind: "no_change", incident: i, reason: "still_in_window" });
  assert.deepEqual(lift({ stillFailing: false }), { kind: "no_change", incident: i, reason: "still_ok" });
  assert.deepEqual(lift({ params: { ...lp, onWindowEnd: "keep_muted" } }), { kind: "no_change", incident: i, reason: "policy_keep_muted" });
  const plain = incident();
  assert.deepEqual(lift({ incident: plain }), { kind: "no_change", incident: plain, reason: "not_muted" });
  const done = incident({ maintenance: true, status: "resolved" });
  assert.deepEqual(lift({ incident: done }), { kind: "no_change", incident: done, reason: "not_muted" });
});

test("C2: invalid numbers are a typed error", () => {
  assert.deepEqual(lift({ at: NaN }), { kind: "error", error: { code: "invalid_input", action: "lift", from: "triggered" } });
  assert.equal(lift({ params: { ...lp, escalationDelayMs: 0 } }).kind, "error");
});

test("suppression: the end is exclusive, other services and non-suppressing windows do not count", () => {
  assert.equal(isSuppressedByMaintenance([w()], "svc-1", AT + 10), false);
  assert.equal(isSuppressedByMaintenance([w()], "svc-1", AT + 9), true);
  assert.equal(isSuppressedByMaintenance([w()], "svc-1", AT - 10), true);
  assert.equal(isSuppressedByMaintenance([w()], "svc-1", AT - 11), false);
  assert.equal(isSuppressedByMaintenance([w()], "svc-2", AT), false);
  assert.equal(isSuppressedByMaintenance([w({ suppressAlerts: false })], "svc-1", AT), false);
});

test("suppression of a group of services: all or any; an empty group is never suppressed", () => {
  const ws = [w()];
  assert.equal(isSuppressedForServices(ws, ["svc-1", "svc-2"], AT, "any_service"), true);
  assert.equal(isSuppressedForServices(ws, ["svc-1", "svc-2"], AT, "all_services"), false);
  assert.equal(isSuppressedForServices(ws, ["svc-1"], AT, "all_services"), true);
  assert.equal(isSuppressedForServices(ws, [], AT, "all_services"), false);
});
