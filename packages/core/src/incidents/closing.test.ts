import assert from "node:assert/strict";
import { test } from "node:test";
import { incident } from "./fixtures.ts";
import { decideOrphanClosures, decideRecovery } from "./closing.ts";
import { decideRepeatNotification } from "./notify.ts";
import type { RepeatParams } from "./notify.ts";
import { findDeployLink, meanMs, timeToAck, timeToResolve } from "./metrics.ts";
import { AGENT_OFFLINE_AFTER_MS, decideAgentOffline, decideAgentOnline } from "./agent.ts";
import { DAY_MS, MINUTE_MS } from "./types.ts";

const check = { id: "chk-1", envId: "prod" };

test("a successful run closes the open record and recovery is sent", () => {
  const r = decideRecovery({ at: 9_000_000, check, run: "ok", incidents: [incident()] });
  assert.equal(r.closed.length, 1);
  assert.equal(r.closed[0]?.incident.status, "resolved");
  assert.equal(r.closed[0]?.events[0]?.data["reason"], "auto");
  assert.deepEqual(r.closed[0]?.timers, [{ kind: "cancel_all", incidentId: "inc-1" }]);
  assert.equal(r.notifyRecovery, true);
});

test("recovery is idempotent: nothing to close means no recovery message", () => {
  const done = incident({ status: "resolved", resolvedAt: 5 });
  const r = decideRecovery({ at: 9, check, run: "ok", incidents: [done] });
  assert.deepEqual(r, { closed: [], notifyRecovery: false });
  assert.deepEqual(decideRecovery({ at: 9, check, run: "ok", incidents: [] }), { closed: [], notifyRecovery: false });
});

test("failed and no_data runs close nothing", () => {
  for (const run of ["fail", "no_data"] as const) {
    assert.equal(decideRecovery({ at: 9, check, run, incidents: [incident()] }).closed.length, 0);
  }
});

test("only records of this check and environment are closed; acknowledged ones too", () => {
  const mine = incident({ id: "a", status: "acknowledged" });
  const otherEnv = incident({ id: "b", envId: "stage" });
  const otherCheck = incident({ id: "c", rootCheckId: "chk-2" });
  const agent = incident({ id: "d", kind: "agent_offline", rootCheckId: null, agentId: "ag" });
  const r = decideRecovery({ at: 9, check, run: "ok", incidents: [mine, otherEnv, otherCheck, agent] });
  assert.deepEqual(r.closed.map((c) => c.incidentId), ["a"]);
});

test("closing only a maintenance record does not send recovery", () => {
  const r = decideRecovery({ at: 9, check, run: "ok", incidents: [incident({ maintenance: true })] });
  assert.equal(r.closed.length, 1);
  assert.equal(r.notifyRecovery, false);
});

test("orphans close after the given number of days, not before", () => {
  const since = 1_000_000;
  const cand = [{ incident: incident(), orphanedSince: since }];
  assert.equal(decideOrphanClosures({ at: since + 7 * DAY_MS - 1, orphanDays: 7, candidates: cand }).length, 0);
  const closed = decideOrphanClosures({ at: since + 7 * DAY_MS, orphanDays: 7, candidates: cand });
  assert.equal(closed.length, 1);
  assert.equal(closed[0]?.events[0]?.data["reason"], "orphaned");
});

test("orphans: existing checks, already resolved records and invalid days are ignored", () => {
  const at = 100 * DAY_MS;
  assert.equal(decideOrphanClosures({ at, orphanDays: 7, candidates: [{ incident: incident(), orphanedSince: null }] }).length, 0);
  assert.equal(decideOrphanClosures({ at, orphanDays: 7, candidates: [{ incident: incident({ status: "resolved" }), orphanedSince: 0 }] }).length, 0);
  assert.equal(decideOrphanClosures({ at, orphanDays: 0, candidates: [{ incident: incident(), orphanedSince: 0 }] }).length, 0);
});

const rp: RepeatParams = { cooldownMs: { warning: 15 * MINUTE_MS, critical: 5 * MINUTE_MS }, repeatWhenAcknowledged: true };
const last = 1_000_000;

test("repeat notification: critical 5 min and warning 15 min from last_notified_at", () => {
  const crit = incident({ lastNotifiedAt: last });
  const early = decideRepeatNotification(crit, { at: last + 5 * MINUTE_MS - 1, params: rp });
  assert.deepEqual(early, { notify: false, reason: "cooldown", nextAt: last + 5 * MINUTE_MS });
  const due = decideRepeatNotification(crit, { at: last + 5 * MINUTE_MS, params: rp });
  assert.equal(due.notify, true);
  const warn = incident({ severity: "warning", lastNotifiedAt: last });
  assert.equal(decideRepeatNotification(warn, { at: last + 10 * MINUTE_MS, params: rp }).notify, false);
  assert.equal(decideRepeatNotification(warn, { at: last + 15 * MINUTE_MS, params: rp }).notify, true);
});

test("repeat notification moves last_notified_at and never started_at", () => {
  const d = decideRepeatNotification(incident(), { at: last + 10 * MINUTE_MS, params: rp });
  assert.equal(d.notify, true);
  if (!d.notify) return;
  assert.deepEqual(d.patch, { lastNotifiedAt: last + 10 * MINUTE_MS });
  assert.equal("startedAt" in d.patch, false);
  assert.equal(d.events[0]?.type, "notified");
});

test("repeat notification: never notified yet, resolved, maintenance, acknowledged policy", () => {
  assert.equal(decideRepeatNotification(incident({ lastNotifiedAt: null }), { at: 1, params: rp }).notify, true);
  const skip = (over: Parameters<typeof incident>[0], params: RepeatParams = rp) => {
    const d = decideRepeatNotification(incident(over), { at: last + DAY_MS, params });
    return d.notify ? "notify" : d.reason;
  };
  assert.equal(skip({ status: "resolved" }), "resolved");
  assert.equal(skip({ maintenance: true }), "maintenance");
  assert.equal(skip({ status: "acknowledged" }), "notify");
  assert.equal(skip({ status: "acknowledged" }, { ...rp, repeatWhenAcknowledged: false }), "acknowledged");
});

test("MTTA and MTTR", () => {
  assert.equal(timeToAck({ startedAt: 100, ackedAt: 400 }), 300);
  assert.equal(timeToAck({ startedAt: 100, ackedAt: null }), null);
  assert.equal(timeToResolve({ startedAt: 100, resolvedAt: 1100 }), 1000);
  assert.equal(timeToResolve({ startedAt: 100, resolvedAt: null }), null);
  assert.equal(meanMs([100, null, 300]), 200);
  assert.equal(meanMs([null]), null);
});

const deploy = (id: string, at: number, over: Partial<{ envId: string; serviceId: string }> = {}) => ({
  id,
  envId: "prod",
  serviceId: "svc-1",
  version: `v-${id}`,
  at,
  ...over,
});
const dl = (deploys: ReturnType<typeof deploy>[], windowMs: number, startedAt = 10 * DAY_MS) =>
  findDeployLink({ incident: { envId: "prod", startedAt }, relatedServiceIds: new Set(["svc-1"]), deploys, windowMs });

test("deploy link: inside the window (parameter), the latest wins, boundary inclusive", () => {
  const s = 10 * DAY_MS;
  const link = dl([deploy("a", s - 40 * MINUTE_MS), deploy("b", s - 20 * MINUTE_MS)], 30 * MINUTE_MS);
  assert.equal(link?.deployId, "b");
  assert.equal(link?.minutesBefore, 20);
  assert.equal(dl([deploy("a", s - 30 * MINUTE_MS)], 30 * MINUTE_MS)?.deployId, "a");
  assert.equal(dl([deploy("a", s - 30 * MINUTE_MS - 1)], 30 * MINUTE_MS), null);
});

test("deploy link: the window is a parameter (Q-23), 2 h catches what 30 min does not", () => {
  const s = 10 * DAY_MS;
  const d = [deploy("a", s - 90 * MINUTE_MS)];
  assert.equal(dl(d, 30 * MINUTE_MS), null);
  assert.equal(dl(d, 120 * MINUTE_MS)?.deployId, "a");
});

test("deploy link: not after the start, not another environment or unrelated service", () => {
  const s = 10 * DAY_MS;
  assert.equal(dl([deploy("a", s + 1)], 30 * MINUTE_MS), null);
  assert.equal(dl([deploy("a", s - 1, { envId: "stage" })], 30 * MINUTE_MS), null);
  assert.equal(dl([deploy("a", s - 1, { serviceId: "svc-9" })], 30 * MINUTE_MS), null);
  assert.equal(dl([deploy("a", s - 1)], 30 * MINUTE_MS)?.event.data["kind"], "possible_deploy");
});

const agent = { id: "ag-1", envId: "prod", lastSeenAt: 1_000_000, serviceIds: ["svc-1"], checkIds: ["c1", "c2"] };
const agentInput = (over: Partial<Parameters<typeof decideAgentOffline>[0]> = {}) => ({
  at: 1_000_000 + AGENT_OFFLINE_AFTER_MS + 1,
  agent,
  openIncidents: [],
  maintenanceWindows: [],
  newIncidentId: "inc-ag",
  severity: "critical" as const,
  escalationDelayMs: null,
  ...over,
});

test("agent offline after more than 60 s: one separate incident, its checks become no_data", () => {
  const d = decideAgentOffline(agentInput());
  assert.equal(d.action, "open");
  if (d.action !== "open") return;
  assert.equal(d.incident.kind, "agent_offline");
  assert.equal(d.incident.agentId, "ag-1");
  assert.equal(d.incident.rootCheckId, null);
  assert.deepEqual(d.noDataCheckIds, ["c1", "c2"]);
  assert.equal(d.notify, true);
});

test("agent: exactly 60 s is still online; an open incident is not duplicated", () => {
  assert.deepEqual(decideAgentOffline(agentInput({ at: 1_000_000 + AGENT_OFFLINE_AFTER_MS })), { action: "none", reason: "online" });
  const open = incident({ id: "x", kind: "agent_offline", rootCheckId: null, agentId: "ag-1" });
  assert.deepEqual(decideAgentOffline(agentInput({ openIncidents: [open] })), { action: "none", reason: "already_open" });
});

test("agent offline under maintenance is labelled and silent; escalation is scheduled otherwise", () => {
  const w = { startsAt: 0, endsAt: 2_000_000_000, serviceIds: ["svc-1"], suppressAlerts: true };
  const m = decideAgentOffline(agentInput({ maintenanceWindows: [w] }));
  assert.equal(m.action === "open" && m.notify, false);
  assert.equal(m.action === "open" && m.incident.maintenance, true);
  const e = decideAgentOffline(agentInput({ escalationDelayMs: 1000 }));
  assert.equal(e.action === "open" && e.timers.length, 1);
});

test("agent back online closes its incident, idempotently", () => {
  const open = incident({ id: "x", kind: "agent_offline", rootCheckId: null, agentId: "ag-1" });
  const r = decideAgentOnline({ at: 5, agentId: "ag-1", openIncidents: [open] });
  assert.equal(r?.kind, "changed");
  assert.equal(decideAgentOnline({ at: 5, agentId: "ag-1", openIncidents: [{ ...open, status: "resolved" }] }), null);
  assert.equal(decideAgentOnline({ at: 5, agentId: "other", openIncidents: [open] }), null);
});
