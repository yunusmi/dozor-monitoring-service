import assert from "node:assert/strict";
import { test } from "node:test";
import { incident } from "./fixtures.ts";
import { decideOpening, isSuppressedByMaintenance, transitiveDependencies } from "./opening.ts";
import type { OpenInput } from "./opening.ts";
import type { FlapResult } from "./flapping.ts";
import type { QuorumResult } from "./quorum.ts";

const tripped: FlapResult = { status: "tripped", failures: 2, considered: 3 };
const okQuorum: QuorumResult = { confirmed: true, required: 2, failing: 2, misconfigured: false, applicable: true };
const NOW = 5_000_000;

function input(over: Partial<OpenInput> = {}): OpenInput {
  return {
    at: NOW,
    check: { id: "chk-1", serviceId: "svc-api", envId: "prod", severity: "critical" },
    agentOffline: false,
    flap: tripped,
    quorum: okQuorum,
    openIncidents: [],
    dependency: { kind: "graph", dependsOn: new Map() },
    maintenanceWindows: [],
    newIncidentId: "inc-new",
    params: { severityRaise: { mode: "ignore" }, escalationDelayMs: 300_000 },
    ...over,
  };
}

test("no open incident: a new triggered incident, notification, escalation timer", () => {
  const d = decideOpening(input());
  assert.equal(d.action, "open");
  if (d.action !== "open") return;
  assert.equal(d.incident.status, "triggered");
  assert.equal(d.incident.startedAt, NOW);
  assert.equal(d.incident.maintenance, false);
  assert.equal(d.notify, true);
  assert.equal(d.incident.lastNotifiedAt, NOW);
  assert.deepEqual(d.events.map((e) => e.type), ["opened", "notified"]);
  assert.deepEqual(d.timers, [{ kind: "schedule", incidentId: "inc-new", name: "escalate", at: NOW + 300_000 }]);
  assert.deepEqual(d.alert, { incidentId: "inc-new", checkId: "chk-1", at: NOW });
});

test("no escalation policy: nothing is scheduled", () => {
  const d = decideOpening(input({ params: { severityRaise: { mode: "ignore" }, escalationDelayMs: null } }));
  assert.equal(d.action === "open" && d.timers.length, 0);
});

test("flapping not tripped, invalid or unconfirmed quorum: no decision to open", () => {
  const notTripped = decideOpening(input({ flap: { status: "not_tripped", failures: 1, considered: 3 } }));
  assert.deepEqual([notTripped.action, notTripped.action === "none" && notTripped.reason], ["none", "flapping_not_tripped"]);
  const invalid = decideOpening(input({ flap: { status: "invalid_params" } }));
  assert.equal(invalid.action === "none" && invalid.reason, "flapping_invalid_params");
  const noQuorum = decideOpening(input({ quorum: { ...okQuorum, confirmed: false, failing: 1 } }));
  assert.equal(noQuorum.action === "none" && noQuorum.reason, "quorum_not_confirmed");
});

test("one location with min_locations 2 is reported, not silently opened", () => {
  const d = decideOpening(input({ quorum: { confirmed: false, required: 2, failing: 1, misconfigured: true, applicable: true } }));
  assert.equal(d.action, "none");
  assert.equal(d.action === "none" && d.reason, "quorum_misconfigured");
  assert.equal(d.quorumMisconfigured, true);
  const opened = decideOpening(input({ quorum: { confirmed: true, required: 1, failing: 1, misconfigured: true, applicable: true } }));
  assert.equal(opened.action, "open");
  assert.equal(opened.quorumMisconfigured, true);
});

test("agent no_data never alerts", () => {
  const d = decideOpening(input({ agentOffline: true }));
  assert.equal(d.action === "none" && d.reason, "agent_no_data");
});

test("an open incident of the same check/env: only last_alert is updated, started_at untouched, no notification", () => {
  const own = incident({ startedAt: 100, lastAlertAt: 200 });
  const d = decideOpening(input({ openIncidents: [own] }));
  assert.equal(d.action, "update_last_alert");
  if (d.action !== "update_last_alert") return;
  assert.equal(d.incidentId, "inc-1");
  assert.deepEqual(d.patch, { lastAlertAt: NOW });
  assert.equal("startedAt" in d.patch, false);
  assert.equal(d.notify, false);
});

test("an incident of the same check in another environment or already resolved does not block a new one", () => {
  const other = incident({ envId: "stage", rootCheckId: "chk-1" });
  const done = incident({ id: "inc-2", status: "resolved" });
  assert.equal(decideOpening(input({ openIncidents: [other, done] })).action, "open");
});

const graph = new Map<string, readonly string[]>([
  ["svc-api", ["svc-db"]],
  ["svc-db", ["svc-disk"]],
]);

test("a failed dependency in the same environment: the alert is grouped, no new incident", () => {
  const root = incident({ id: "inc-db", rootCheckId: "chk-db", rootServiceId: "svc-db" });
  const d = decideOpening(input({ openIncidents: [root], dependency: { kind: "graph", dependsOn: graph } }));
  assert.equal(d.action, "group");
  if (d.action !== "group") return;
  assert.equal(d.incidentId, "inc-db");
  assert.deepEqual(d.alert, { incidentId: "inc-db", checkId: "chk-1", at: NOW });
  assert.equal(d.events[0]?.type, "grouped");
  assert.equal(d.notify, false);
});

test("grouping is transitive and picks the most upstream failed service", () => {
  const db = incident({ id: "inc-db", rootCheckId: "chk-db", rootServiceId: "svc-db", startedAt: 1 });
  const disk = incident({ id: "inc-disk", rootCheckId: "chk-disk", rootServiceId: "svc-disk", startedAt: 2 });
  const d = decideOpening(input({ openIncidents: [db, disk], dependency: { kind: "graph", dependsOn: graph } }));
  assert.equal(d.action === "group" && d.incidentId, "inc-disk");
  const only = decideOpening(input({ openIncidents: [disk], dependency: { kind: "graph", dependsOn: graph } }));
  assert.equal(only.action === "group" && only.incidentId, "inc-disk");
});

test("a dependency incident in another environment or resolved does not group", () => {
  const stage = incident({ id: "inc-db", rootCheckId: "chk-db", rootServiceId: "svc-db", envId: "stage" });
  const done = incident({ id: "inc-db2", rootCheckId: "chk-db2", rootServiceId: "svc-db", status: "resolved" });
  const d = decideOpening(input({ openIncidents: [stage, done], dependency: { kind: "graph", dependsOn: graph } }));
  assert.equal(d.action, "open");
});

test("a failed service that is not a dependency does not group", () => {
  const unrelated = incident({ id: "inc-x", rootCheckId: "chk-x", rootServiceId: "svc-other" });
  assert.equal(decideOpening(input({ openIncidents: [unrelated], dependency: { kind: "graph", dependsOn: graph } })).action, "open");
});

test("cycles in the graph do not hang and still resolve a root", () => {
  const cyc = new Map<string, readonly string[]>([
    ["svc-api", ["svc-db"]],
    ["svc-db", ["svc-api"]],
  ]);
  assert.deepEqual([...transitiveDependencies(cyc, "svc-api")], ["svc-db"]);
  const root = incident({ id: "inc-db", rootCheckId: "chk-db", rootServiceId: "svc-db" });
  const d = decideOpening(input({ openIncidents: [root], dependency: { kind: "graph", dependsOn: cyc } }));
  assert.equal(d.action === "group" && d.incidentId, "inc-db");
});

test("a root resolved by the caller is used; a missing or foreign one falls through to a new incident", () => {
  const root = incident({ id: "inc-db", rootCheckId: "chk-db", rootServiceId: "svc-db" });
  const g = decideOpening(input({ openIncidents: [root], dependency: { kind: "resolved", rootIncidentId: "inc-db" } }));
  assert.equal(g.action === "group" && g.incidentId, "inc-db");
  assert.equal(decideOpening(input({ openIncidents: [root], dependency: { kind: "resolved", rootIncidentId: null } })).action, "open");
  assert.equal(decideOpening(input({ openIncidents: [root], dependency: { kind: "resolved", rootIncidentId: "nope" } })).action, "open");
});

const win = { startsAt: NOW - 10, endsAt: NOW + 10, serviceIds: ["svc-api"], suppressAlerts: true };

test("maintenance with suppress_alerts: opened with the label, nobody notified, no escalation", () => {
  const d = decideOpening(input({ maintenanceWindows: [win] }));
  assert.equal(d.action, "open");
  if (d.action !== "open") return;
  assert.equal(d.incident.maintenance, true);
  assert.equal(d.notify, false);
  assert.equal(d.incident.lastNotifiedAt, null);
  assert.deepEqual(d.events.map((e) => e.type), ["opened"]);
  assert.deepEqual(d.timers, []);
});

test("maintenance windows: boundaries, other service, no suppress flag", () => {
  assert.equal(isSuppressedByMaintenance([win], "svc-api", NOW + 10), false); // end is exclusive
  assert.equal(isSuppressedByMaintenance([win], "svc-api", NOW - 10), true);
  assert.equal(isSuppressedByMaintenance([win], "svc-other", NOW), false);
  assert.equal(isSuppressedByMaintenance([{ ...win, suppressAlerts: false }], "svc-api", NOW), false);
  assert.equal(decideOpening(input({ maintenanceWindows: [{ ...win, suppressAlerts: false }] })).action === "open", true);
});

test("severity raise (Q-16): ignore keeps the incident as is", () => {
  const own = incident({ severity: "warning" });
  const d = decideOpening(input({ openIncidents: [own] }));
  assert.equal(d.action === "update_last_alert" && d.patch.severity, undefined);
  assert.equal(d.action === "update_last_alert" && d.notify, false);
});

test("severity raise (Q-16): raise on the same incident, with or without immediate notification", () => {
  const own = incident({ severity: "warning" });
  const quiet = decideOpening(input({ openIncidents: [own], params: { severityRaise: { mode: "raise", notifyImmediately: false }, escalationDelayMs: null } }));
  assert.equal(quiet.action === "update_last_alert" && quiet.patch.severity, "critical");
  assert.equal(quiet.action === "update_last_alert" && quiet.notify, false);
  const loud = decideOpening(input({ openIncidents: [own], params: { severityRaise: { mode: "raise", notifyImmediately: true }, escalationDelayMs: null } }));
  assert.equal(loud.action === "update_last_alert" && loud.notify, true);
  assert.equal(loud.action === "update_last_alert" && loud.patch.lastNotifiedAt, NOW);
  assert.deepEqual(loud.action === "update_last_alert" && loud.events.map((e) => e.type), ["note", "notified"]);
});

test("severity raise never lowers, and does not notify a maintenance incident", () => {
  const raise = { severityRaise: { mode: "raise", notifyImmediately: true }, escalationDelayMs: null } as const;
  const crit = decideOpening(input({ openIncidents: [incident({ severity: "critical" })], check: { id: "chk-1", serviceId: "svc-api", envId: "prod", severity: "warning" }, params: raise }));
  assert.equal(crit.action === "update_last_alert" && crit.patch.severity, undefined);
  const maint = decideOpening(input({ openIncidents: [incident({ severity: "warning", maintenance: true })], params: raise }));
  assert.equal(maint.action === "update_last_alert" && maint.notify, false);
});
