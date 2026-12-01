import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_OFFLINE_AFTER_MS, decideAgentOffline, decideAgentOnline } from "./agent.ts";
import type { AgentOfflineParams, AgentRef } from "./agent.ts";
import { incident } from "./fixtures.ts";
import type { MaintenanceWindow } from "./maintenance.ts";

const agent: AgentRef = {
  id: "ag-1",
  lastSeenAt: 1_000_000,
  environments: [{ envId: "prod", serviceIds: ["svc-1", "svc-2"] }],
  checkIds: ["c1", "c2"],
};
const AT = 1_000_000 + AGENT_OFFLINE_AFTER_MS + 1;
const ap: AgentOfflineParams = { severity: "critical", escalationDelayMs: null, suppressWhen: "all_services" };
const ids = new Map([["prod", "inc-ag-prod"], ["stage", "inc-ag-stage"]]);
const off = (over: Partial<Parameters<typeof decideAgentOffline>[0]> = {}) =>
  decideAgentOffline({ at: AT, agent, openIncidents: [], maintenanceWindows: [], newIncidentIds: ids, params: ap, ...over });

const agentInc = (over: Partial<Parameters<typeof incident>[0]> = {}) =>
  incident({ id: "x", kind: "agent_offline", rootCheckId: null, rootServiceId: null, agentId: "ag-1", ...over });

test("offline after more than 60 s: a separate incident per environment, the whole decision", () => {
  assert.deepEqual(off(), {
    status: "offline",
    noDataCheckIds: ["c1", "c2"],
    affectedIncidentIds: [],
    envs: [
      {
        envId: "prod",
        action: "open",
        incident: agentInc({ id: "inc-ag-prod", startedAt: AT, lastNotifiedAt: AT, lastAlertAt: AT }),
        events: [
          { type: "opened", at: AT, actorId: null, data: { agentId: "ag-1", maintenance: false } },
          { type: "notified", at: AT, actorId: null, data: { reason: "opened" } },
        ],
        timers: [],
        notify: true,
      },
    ],
  });
});

test("exactly 60 s is still online; bad numbers are a typed result", () => {
  assert.deepEqual(off({ at: 1_000_000 + AGENT_OFFLINE_AFTER_MS }), { status: "online" });
  assert.deepEqual(off({ at: NaN }), { status: "invalid_params" });
  assert.deepEqual(off({ agent: { ...agent, lastSeenAt: NaN } }), { status: "invalid_params" });
  assert.deepEqual(off({ params: { ...ap, offlineAfterMs: 0 } }), { status: "invalid_params" });
  assert.deepEqual(off({ params: { ...ap, escalationDelayMs: -5 } }), { status: "invalid_params" });
  assert.deepEqual(off({ newIncidentIds: new Map() }), { status: "invalid_params" });
});

test("I7: noDataCheckIds are returned on every tick, an open incident is not duplicated", () => {
  const r = off({ openIncidents: [agentInc()] });
  assert.deepEqual(r, {
    status: "offline",
    noDataCheckIds: ["c1", "c2"],
    affectedIncidentIds: [],
    envs: [{ envId: "prod", action: "none", reason: "already_open" }],
  });
});

test("I7: duplicates are judged per environment; an incident of another agent or a resolved one does not count", () => {
  const two: AgentRef = { ...agent, environments: [{ envId: "prod", serviceIds: ["svc-1"] }, { envId: "stage", serviceIds: ["svc-3"] }] };
  const r = off({ agent: two, openIncidents: [agentInc({ envId: "prod" })] });
  assert.equal(r.status === "offline" && r.envs.map((e) => `${e.envId}:${e.action}`).join(","), "prod:none,stage:open");
  const other = off({ openIncidents: [agentInc({ agentId: "ag-2" }), agentInc({ id: "y", status: "resolved" })] });
  assert.equal(other.status === "offline" && other.envs[0]?.action, "open");
});

test("I7: open incidents of the agent's checks are listed while its results are no_data", () => {
  const mine = incident({ id: "m1", rootCheckId: "c2" });
  const foreign = incident({ id: "f1", rootCheckId: "c9" });
  const done = incident({ id: "d1", rootCheckId: "c1", status: "resolved" });
  const r = off({ openIncidents: [mine, foreign, done] });
  assert.deepEqual(r.status === "offline" && r.affectedIncidentIds, ["m1"]);
});

const win = (serviceIds: string[]): MaintenanceWindow => ({ startsAt: 0, endsAt: 2_000_000_000, serviceIds, suppressAlerts: true });

test("I10: suppressed only if all services are in a window, or any - by parameter", () => {
  const partial = [win(["svc-1"])];
  const open = (suppressWhen: "all_services" | "any_service", windows: MaintenanceWindow[]) => {
    const r = off({ maintenanceWindows: windows, params: { ...ap, suppressWhen } });
    const e = r.status === "offline" ? r.envs[0] : undefined;
    return e?.action === "open" ? [e.incident.maintenance, e.notify, e.events.length] : null;
  };
  assert.deepEqual(open("all_services", partial), [false, true, 2]);
  assert.deepEqual(open("any_service", partial), [true, false, 1]);
  assert.deepEqual(open("all_services", [win(["svc-1", "svc-2"])]), [true, false, 1]);
});

test("escalation is scheduled only when notified", () => {
  const e = off({ params: { ...ap, escalationDelayMs: 1000 } });
  const env = e.status === "offline" ? e.envs[0] : undefined;
  assert.deepEqual(env?.action === "open" && env.timers, [{ kind: "schedule", incidentId: "inc-ag-prod", name: "escalate", at: AT + 1000 }]);
  const m = off({ params: { ...ap, escalationDelayMs: 1000 }, maintenanceWindows: [win(["svc-1", "svc-2"])] });
  const me = m.status === "offline" ? m.envs[0] : undefined;
  assert.deepEqual(me?.action === "open" && [me.timers, me.incident.escalateAt], [[], null]);
});

const onp = { recoveryForMaintenance: false, ackOnResolve: "leave_null" } as const;

test("agent back online closes its incidents in every environment, idempotently, with per-record recovery", () => {
  const a = agentInc({ id: "a", envId: "prod" });
  const b = agentInc({ id: "b", envId: "stage", maintenance: true });
  const resolved = agentInc({ id: "c", status: "resolved" });
  const other = agentInc({ id: "d", agentId: "ag-2" });
  const r = decideAgentOnline({ at: 5_000_000, agentId: "ag-1", openIncidents: [a, b, resolved, other], params: onp });
  assert.deepEqual(r.closed.map((c) => [c.incidentId, c.notifyRecovery]), [["a", true], ["b", false]]);
  assert.equal(r.notifyRecovery, true);
  assert.deepEqual(decideAgentOnline({ at: 5, agentId: "ag-1", openIncidents: [resolved], params: onp }), { closed: [], notifyRecovery: false });
  assert.deepEqual(decideAgentOnline({ at: NaN, agentId: "ag-1", openIncidents: [a], params: onp }), { closed: [], notifyRecovery: false });
});
