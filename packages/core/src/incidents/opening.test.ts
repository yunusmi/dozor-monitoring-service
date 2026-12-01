import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudRound, incident, quorumParams, seq } from "./fixtures.ts";
import { decideOpening, transitiveDependencies } from "./opening.ts";
import type { OpenDecision, OpenInput, OpenParams } from "./opening.ts";
import { expectOf } from "./types.ts";
import type { Incident } from "./types.ts";

const NOW = 5_000_000;

const params: OpenParams = {
  severityRaise: { mode: "ignore" },
  escalationDelayMs: 300_000,
  windowAfterClose: "keep",
  ownVsGrouping: "own_first",
  groupIntoMutedRoot: "group",
  criticalIntoQuietRoot: "silent",
  groupThroughHealthyService: true,
};

function input(over: Partial<OpenInput> = {}): OpenInput {
  return {
    at: NOW,
    check: { id: "chk-1", serviceId: "svc-api", envId: "prod", severity: "critical" },
    rounds: seq("FF"),
    quorum: quorumParams(),
    flap: { n: 2, m: 3, window: "lastM" },
    lastProcessedAt: null,
    lastClosedAt: null,
    openIncidents: [],
    existingAlerts: [],
    dependency: { kind: "graph", dependsOn: new Map() },
    maintenanceWindows: [],
    newIncidentId: "inc-new",
    params,
    ...over,
  };
}

const withParams = (p: Partial<OpenParams>): OpenParams => ({ ...params, ...p });
const reasonOf = (d: OpenDecision): string => (d.action === "none" ? d.reason : `action:${d.action}`);

test("a tripped failed run opens a new incident: every field, events, timers, alert", () => {
  const d = decideOpening(input());
  assert.deepEqual(d, {
    action: "open",
    quorumMisconfigured: false,
    incident: {
      id: "inc-new",
      kind: "check",
      envId: "prod",
      rootCheckId: "chk-1",
      rootServiceId: "svc-api",
      agentId: null,
      severity: "critical",
      status: "triggered",
      startedAt: NOW,
      ackedAt: null,
      ackedBy: null,
      resolvedAt: null,
      escalated: false,
      escalationLevel: 0,
      lastNotifiedAt: NOW,
      lastAlertAt: NOW,
      escalateAt: NOW + 300_000,
      maintenance: false,
    },
    alert: { incidentId: "inc-new", checkId: "chk-1", at: NOW, isNew: true },
    events: [
      { type: "opened", at: NOW, actorId: null, data: { checkId: "chk-1", severity: "critical", maintenance: false } },
      { type: "notified", at: NOW, actorId: null, data: { reason: "opened" } },
    ],
    timers: [{ kind: "schedule", incidentId: "inc-new", name: "escalate", at: NOW + 300_000 }],
    notify: true,
  });
});

test("no escalation policy: nothing is scheduled", () => {
  const d = decideOpening(input({ params: withParams({ escalationDelayMs: null }) }));
  assert.equal(d.action, "open");
  if (d.action !== "open") return;
  assert.deepEqual(d.timers, []);
  assert.equal(d.incident.escalateAt, null);
});

test("C1: the current run decides - a success or no_data run never opens, even if the window still holds failures", () => {
  assert.equal(reasonOf(decideOpening(input({ rounds: seq("FF.") }))), "current_run_not_failed");
  assert.equal(reasonOf(decideOpening(input({ rounds: seq("FFx") }))), "current_run_not_failed");
  assert.equal(reasonOf(decideOpening(input({ rounds: seq("F.F.") }))), "current_run_not_failed");
  // And it must not update or group either: an open incident is untouched by a success.
  const own = incident();
  assert.equal(reasonOf(decideOpening(input({ rounds: seq("FF."), openIncidents: [own] }))), "current_run_not_failed");
});

test("flapping over rounds: 2 of 3 versus consecutive (Q-04), not tripped, invalid", () => {
  assert.equal(decideOpening(input({ rounds: seq("F.F") })).action, "open");
  assert.equal(reasonOf(decideOpening(input({ rounds: seq("F.F"), flap: { n: 2, m: 3, window: "consecutive" } }))), "flapping_not_tripped");
  assert.equal(reasonOf(decideOpening(input({ rounds: seq("F") }))), "flapping_not_tripped");
  assert.equal(reasonOf(decideOpening(input({ flap: { n: 4, m: 3, window: "lastM" } }))), "flapping_invalid_params");
});

test("C3: quorum and flapping use the same rounds; an unconfirmed failure does not count as a failure", () => {
  const oneLoc = (at: number): ReturnType<typeof cloudRound> => cloudRound(at, "F..");
  const d = decideOpening(input({ rounds: [oneLoc(1000), oneLoc(2000)] }));
  assert.equal(reasonOf(d), "quorum_not_confirmed");
  // Failed in 2 of 3 locations in only the current round, earlier rounds were healthy: quorum ok, flapping not tripped.
  const e = decideOpening(input({ rounds: [cloudRound(1000, "..."), cloudRound(2000, "..."), cloudRound(3000, "FF.")] }));
  assert.equal(reasonOf(e), "flapping_not_tripped");
  const f = decideOpening(input({ rounds: [cloudRound(1000, "FF."), cloudRound(2000, "FF.")] }));
  assert.equal(f.action, "open");
});

test("C3: one selected location with min_locations 2 is reported, per policy", () => {
  const rounds = [cloudRound(1000, "F"), cloudRound(2000, "F")];
  const blocked = decideOpening(input({ rounds, quorum: quorumParams({ selectedCloudLocations: 1 }) }));
  assert.deepEqual(blocked, { action: "none", reason: "quorum_misconfigured", quorumMisconfigured: true });
  const lowered = decideOpening(input({ rounds, quorum: quorumParams({ selectedCloudLocations: 1, underProvisioned: "use_available" }) }));
  assert.equal(lowered.action, "open");
  assert.equal(lowered.quorumMisconfigured, true);
  const bad = decideOpening(input({ quorum: quorumParams({ minLocations: NaN }) }));
  assert.deepEqual(bad, { action: "none", reason: "quorum_invalid_params", quorumMisconfigured: false });
});

test("I5: an offline agent does not drop confirmed cloud failures, and alone it never alerts", () => {
  const agentFail = { location: "agent:a1", source: "agent", outcome: "fail" } as const;
  const mixed = (at: number) => ({ at, results: [...cloudRound(at, "FF.").results, agentFail] });
  const q = quorumParams({ offlineLocations: new Set(["agent:a1"]) });
  assert.equal(decideOpening(input({ rounds: [mixed(1000), mixed(2000)], quorum: q })).action, "open");
  const only = (at: number) => ({ at, results: [agentFail] });
  const d = decideOpening(input({ rounds: [only(1000), only(2000)], quorum: quorumParams({ selectedCloudLocations: 0, offlineLocations: new Set(["agent:a1"]) }) }));
  assert.equal(reasonOf(d), "current_run_not_failed");
});

test("Q-27: after a close the window restarts or keeps old failures, by parameter", () => {
  const rounds = seq("FF"); // at 1000 and 2000
  const closed = { lastClosedAt: 1500 };
  assert.equal(decideOpening(input({ ...closed, params: withParams({ windowAfterClose: "keep" }) })).action, "open");
  assert.equal(reasonOf(decideOpening(input({ ...closed, rounds, params: withParams({ windowAfterClose: "restart" }) }))), "flapping_not_tripped");
  const more = seq("FFF");
  assert.equal(decideOpening(input({ rounds: more, lastClosedAt: 1500, params: withParams({ windowAfterClose: "restart" }) })).action, "open");
});

test("I8: a result not newer than the last processed one changes nothing", () => {
  assert.equal(reasonOf(decideOpening(input({ lastProcessedAt: 2000 }))), "stale_result");
  assert.equal(reasonOf(decideOpening(input({ lastProcessedAt: 9000 }))), "stale_result");
  assert.equal(decideOpening(input({ lastProcessedAt: 1999 })).action, "open");
});

test("invalid input fails closed", () => {
  assert.equal(reasonOf(decideOpening(input({ at: NaN }))), "invalid_input");
  assert.equal(reasonOf(decideOpening(input({ rounds: [] }))), "invalid_input");
  assert.equal(reasonOf(decideOpening(input({ params: withParams({ escalationDelayMs: 0 }) }))), "invalid_input");
});

test("an open incident of the same check/env: last_alert and the alert row, started_at untouched, no notification", () => {
  const own = incident({ startedAt: 100, lastAlertAt: 200 });
  const d = decideOpening(input({ openIncidents: [own], existingAlerts: [{ incidentId: "inc-1", checkId: "chk-1" }] }));
  assert.deepEqual(d, {
    action: "update_last_alert",
    quorumMisconfigured: false,
    incidentId: "inc-1",
    incident: { ...own, lastAlertAt: NOW },
    patch: { lastAlertAt: NOW },
    expect: expectOf(own),
    alert: { incidentId: "inc-1", checkId: "chk-1", at: NOW, isNew: false },
    events: [],
    notify: false,
  });
});

test("an incident of the same check in another environment, resolved, or of an agent does not block a new one", () => {
  const other = incident({ envId: "stage" });
  const done = incident({ id: "inc-2", status: "resolved" });
  const agent = incident({ id: "inc-3", kind: "agent_offline", rootCheckId: "chk-1" });
  assert.equal(decideOpening(input({ openIncidents: [other, done, agent] })).action, "open");
});

const graph = new Map<string, readonly string[]>([
  ["svc-api", ["svc-db"]],
  ["svc-db", ["svc-disk"]],
]);
const dep = { kind: "graph", dependsOn: graph } as const;
const dbRoot = (over: Partial<Incident> = {}) => incident({ id: "inc-db", rootCheckId: "chk-db", rootServiceId: "svc-db", ...over });

test("a failed dependency in the same environment: grouped, the whole decision", () => {
  const root = dbRoot();
  const d = decideOpening(input({ openIncidents: [root], dependency: dep }));
  assert.deepEqual(d, {
    action: "group",
    quorumMisconfigured: false,
    incidentId: "inc-db",
    incident: { ...root, lastAlertAt: NOW },
    patch: { lastAlertAt: NOW },
    expect: expectOf(root),
    alert: { incidentId: "inc-db", checkId: "chk-1", at: NOW, isNew: true },
    events: [{ type: "grouped", at: NOW, actorId: null, data: { checkId: "chk-1", serviceId: "svc-api" } }],
    notify: false,
  });
});

test("I3: the grouped event only for the first alert of a check in the incident", () => {
  const d = decideOpening(input({ openIncidents: [dbRoot()], dependency: dep, existingAlerts: [{ incidentId: "inc-db", checkId: "chk-1" }] }));
  assert.equal(d.action, "group");
  if (d.action !== "group") return;
  assert.deepEqual(d.events, []);
  assert.equal(d.alert.isNew, false);
  const other = decideOpening(input({ openIncidents: [dbRoot()], dependency: dep, existingAlerts: [{ incidentId: "other", checkId: "chk-1" }] }));
  assert.equal(other.action === "group" && other.alert.isNew, true);
});

test("grouping is transitive and picks the most upstream failed service", () => {
  const db = dbRoot({ startedAt: 1 });
  const disk = incident({ id: "inc-disk", rootCheckId: "chk-disk", rootServiceId: "svc-disk", startedAt: 2 });
  const both = decideOpening(input({ openIncidents: [db, disk], dependency: dep }));
  assert.equal(both.action === "group" ? both.incidentId : both.action, "inc-disk");
  const only = decideOpening(input({ openIncidents: [disk], dependency: dep }));
  assert.equal(only.action === "group" ? only.incidentId : only.action, "inc-disk");
});

test("I10: grouping through a healthy service is a parameter", () => {
  const disk = incident({ id: "inc-disk", rootCheckId: "chk-disk", rootServiceId: "svc-disk" });
  const through = decideOpening(input({ openIncidents: [disk], dependency: dep, params: withParams({ groupThroughHealthyService: true }) }));
  assert.equal(through.action, "group");
  const stop = decideOpening(input({ openIncidents: [disk], dependency: dep, params: withParams({ groupThroughHealthyService: false }) }));
  assert.equal(stop.action, "open");
  const failedMiddle = decideOpening(input({ openIncidents: [disk, dbRoot()], dependency: dep, params: withParams({ groupThroughHealthyService: false }) }));
  assert.equal(failedMiddle.action === "group" ? failedMiddle.incidentId : failedMiddle.action, "inc-disk");
});

test("a dependency incident in another environment, resolved, or not a dependency does not group", () => {
  const stage = dbRoot({ envId: "stage" });
  const done = dbRoot({ id: "inc-db2", status: "resolved" });
  const unrelated = incident({ id: "inc-x", rootCheckId: "chk-x", rootServiceId: "svc-other" });
  assert.equal(decideOpening(input({ openIncidents: [stage, done, unrelated], dependency: dep })).action, "open");
});

test("cycles terminate; the tie between candidates is broken by start time, then by plain id order", () => {
  const cyc = new Map<string, readonly string[]>([
    ["svc-api", ["svc-db", "svc-cache"]],
    ["svc-db", ["svc-cache"]],
    ["svc-cache", ["svc-db"]],
  ]);
  assert.deepEqual([...transitiveDependencies(cyc, "svc-api")].sort(), ["svc-cache", "svc-db"]);
  assert.deepEqual([...transitiveDependencies(new Map([["a", ["b"]], ["b", ["a"]]]), "a")], ["b"]);
  const db = (id: string, startedAt: number) => dbRoot({ id, startedAt });
  const cache = (id: string, startedAt: number) => incident({ id, rootCheckId: "chk-c", rootServiceId: "svc-cache", startedAt });
  const run = (list: Incident[]) => {
    const d = decideOpening(input({ openIncidents: list, dependency: { kind: "graph", dependsOn: cyc } }));
    return d.action === "group" ? d.incidentId : d.action;
  };
  assert.equal(run([db("b", 5), cache("a", 9)]), "b"); // earliest start
  assert.equal(run([db("b", 5), cache("a", 5)]), "a"); // equal start: smaller id
  assert.equal(run([cache("Z", 5), db("a", 5)]), "Z"); // plain code-unit order, not locale
});

test("a root resolved by the caller is used; a missing or foreign one falls through to a new incident", () => {
  const root = dbRoot();
  const g = decideOpening(input({ openIncidents: [root], dependency: { kind: "resolved", rootIncidentId: "inc-db" } }));
  assert.equal(g.action === "group" ? g.incidentId : g.action, "inc-db");
  assert.equal(decideOpening(input({ openIncidents: [root], dependency: { kind: "resolved", rootIncidentId: null } })).action, "open");
  assert.equal(decideOpening(input({ openIncidents: [root], dependency: { kind: "resolved", rootIncidentId: "nope" } })).action, "open");
  const foreign = dbRoot({ envId: "stage" });
  assert.equal(decideOpening(input({ openIncidents: [foreign], dependency: { kind: "resolved", rootIncidentId: "inc-db" } })).action, "open");
});

test("I2/Q-31: own incident versus grouping is a parameter", () => {
  const own = incident({ lastAlertAt: 200 });
  const args = { openIncidents: [own, dbRoot()], dependency: dep } as const;
  const first = decideOpening(input({ ...args, params: withParams({ ownVsGrouping: "own_first" }) }));
  assert.equal(first.action === "update_last_alert" ? first.incidentId : first.action, "inc-1");
  const grouped = decideOpening(input({ ...args, params: withParams({ ownVsGrouping: "group_first" }) }));
  assert.equal(grouped.action === "group" ? grouped.incidentId : grouped.action, "inc-db");
  const noRoot = decideOpening(input({ openIncidents: [own], dependency: dep, params: withParams({ ownVsGrouping: "group_first" }) }));
  assert.equal(noRoot.action, "update_last_alert");
});

const window1 = { startsAt: NOW - 10, endsAt: NOW + 10, serviceIds: ["svc-api"], suppressAlerts: true };

test("maintenance with suppress_alerts: opened with the label, nobody notified, no escalation", () => {
  const d = decideOpening(input({ maintenanceWindows: [window1] }));
  assert.equal(d.action, "open");
  if (d.action !== "open") return;
  assert.deepEqual(d.incident, { ...incident({ id: "inc-new", rootServiceId: "svc-api", startedAt: NOW, lastNotifiedAt: null, lastAlertAt: NOW, maintenance: true }) });
  assert.deepEqual(d.events, [{ type: "opened", at: NOW, actorId: null, data: { checkId: "chk-1", severity: "critical", maintenance: true } }]);
  assert.deepEqual(d.timers, []);
  assert.equal(d.notify, false);
});

test("maintenance windows: the end is exclusive, other services and non-suppressing windows do not count", () => {
  const open = (w: typeof window1, at = NOW) => decideOpening(input({ at, maintenanceWindows: [w] }));
  const label = (d: OpenDecision) => (d.action === "open" ? d.incident.maintenance : d.action);
  assert.equal(label(open(window1, NOW + 10)), false);
  assert.equal(label(open(window1, NOW - 10)), true);
  assert.equal(label(open({ ...window1, serviceIds: ["svc-other"] })), false);
  assert.equal(label(open({ ...window1, suppressAlerts: false })), false);
});

test("C2: an alert that is not in a window is not silently grouped into a muted root (parameter)", () => {
  const muted = dbRoot({ maintenance: true, lastNotifiedAt: null });
  const grouped = decideOpening(input({ openIncidents: [muted], dependency: dep, params: withParams({ groupIntoMutedRoot: "group" }) }));
  assert.equal(grouped.action, "group");
  const own = decideOpening(input({ openIncidents: [muted], dependency: dep, params: withParams({ groupIntoMutedRoot: "open_own" }) }));
  assert.equal(own.action, "open");
  // An alert that is itself in a window joins the muted root silently in both modes.
  const inWindow = decideOpening(input({ openIncidents: [muted], dependency: dep, maintenanceWindows: [window1], params: withParams({ groupIntoMutedRoot: "open_own" }) }));
  assert.equal(inWindow.action, "group");
});

const raise = (notifyImmediately: boolean) => withParams({ severityRaise: { mode: "raise", notifyImmediately } });

test("Q-16: ignore keeps the incident as is", () => {
  const own = incident({ severity: "warning" });
  const d = decideOpening(input({ openIncidents: [own] }));
  assert.deepEqual(d.action === "update_last_alert" && d.patch, { lastAlertAt: NOW });
});

test("Q-16: raise on the same incident, quietly or with an immediate notification", () => {
  const own = incident({ severity: "warning" });
  const note = { type: "note", at: NOW, actorId: null, data: { kind: "severity_raised", from: "warning", to: "critical" } } as const;
  const quiet = decideOpening(input({ openIncidents: [own], params: raise(false) }));
  assert.deepEqual(quiet.action === "update_last_alert" && [quiet.patch, quiet.events, quiet.notify], [{ lastAlertAt: NOW, severity: "critical" }, [note], false]);
  const loud = decideOpening(input({ openIncidents: [own], params: raise(true) }));
  assert.deepEqual(loud.action === "update_last_alert" && [loud.patch, loud.events, loud.notify], [
    { lastAlertAt: NOW, severity: "critical", lastNotifiedAt: NOW },
    [note, { type: "notified", at: NOW, actorId: null, data: { reason: "severity_raised" } }],
    true,
  ]);
});

test("Q-16: a raise never lowers, and does not notify a muted incident", () => {
  const crit = decideOpening(input({ check: { id: "chk-1", serviceId: "svc-api", envId: "prod", severity: "warning" }, openIncidents: [incident()], params: raise(true) }));
  assert.deepEqual(crit.action === "update_last_alert" && crit.patch, { lastAlertAt: NOW });
  const muted = decideOpening(input({ openIncidents: [incident({ severity: "warning", maintenance: true })], params: raise(true) }));
  assert.deepEqual(muted.action === "update_last_alert" && [muted.patch, muted.notify], [{ lastAlertAt: NOW, severity: "critical" }, false]);
});

test("I1/Q-28: a critical alert grouped into a warning or acknowledged root, by parameter", () => {
  const g = (root: Incident, p: Partial<OpenParams>) => {
    const d = decideOpening(input({ openIncidents: [root], dependency: dep, params: withParams(p) }));
    if (d.action !== "group") throw new Error("expected group, got " + d.action);
    return d;
  };
  const warn = dbRoot({ severity: "warning" });
  const grouped = { type: "grouped", at: NOW, actorId: null, data: { checkId: "chk-1", serviceId: "svc-api" } } as const;
  const notified = { type: "notified", at: NOW, actorId: null, data: { reason: "critical_in_quiet_root" } } as const;
  const silent = g(warn, { criticalIntoQuietRoot: "silent" });
  assert.deepEqual([silent.patch, silent.events, silent.notify], [{ lastAlertAt: NOW }, [grouped], false]);
  const loud = g(warn, { criticalIntoQuietRoot: "notify" });
  assert.deepEqual([loud.patch, loud.events, loud.notify], [{ lastAlertAt: NOW, lastNotifiedAt: NOW }, [grouped, notified], true]);
  const acked = dbRoot({ status: "acknowledged" });
  assert.equal(g(acked, { criticalIntoQuietRoot: "notify" }).notify, true);
  assert.equal(g(acked, { criticalIntoQuietRoot: "silent" }).notify, false);
  // A critical, unacknowledged root already woke somebody: nothing extra.
  assert.equal(g(dbRoot(), { criticalIntoQuietRoot: "notify" }).notify, false);
  // A muted root is never notified through this path.
  assert.equal(g(dbRoot({ severity: "warning", maintenance: true }), { criticalIntoQuietRoot: "notify" }).notify, false);
});

test("I1: the severity raise applies to a grouping root too", () => {
  const warn = dbRoot({ severity: "warning" });
  const d = decideOpening(input({ openIncidents: [warn], dependency: dep, params: raise(true) }));
  assert.equal(d.action, "group");
  if (d.action !== "group") return;
  assert.deepEqual(d.patch, { lastAlertAt: NOW, severity: "critical", lastNotifiedAt: NOW });
  assert.deepEqual(d.events.map((e) => e.type), ["grouped", "note", "notified"]);
  assert.equal(d.incident.severity, "critical");
  assert.equal(d.notify, true);
});
