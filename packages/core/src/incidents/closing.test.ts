import assert from "node:assert/strict";
import { test } from "node:test";
import { decideOrphanClosures, decideRecovery } from "./closing.ts";
import type { CloseParams } from "./closing.ts";
import { cloudRound, incident, quorumParams } from "./fixtures.ts";
import { expectOf, DAY_MS } from "./types.ts";
import type { Incident } from "./types.ts";

const check = { id: "chk-1", envId: "prod" };
const AT = 9_000_000;
const params: CloseParams = { recoveryPolicy: "any_location", recoveryForMaintenance: false, ackOnResolve: "leave_null" };

const rec = (over: Partial<Parameters<typeof decideRecovery>[0]> = {}) =>
  decideRecovery({
    at: AT,
    check,
    round: cloudRound(8_000_000, "..."),
    quorum: quorumParams(),
    lastProcessedAt: null,
    incidents: [incident()],
    params,
    ...over,
  });

test("a successful run closes the open record: the whole closure, recovery is sent", () => {
  const i = incident();
  const r = rec();
  assert.deepEqual(r, {
    skipped: null,
    notifyRecovery: true,
    closed: [
      {
        incidentId: "inc-1",
        incident: { ...i, status: "resolved", resolvedAt: AT, escalateAt: null },
        patch: { status: "resolved", resolvedAt: AT, escalateAt: null },
        expect: expectOf(i),
        events: [{ type: "resolved", at: AT, actorId: null, data: { reason: "auto", mttrMs: AT - 1_000_000 } }],
        timers: [{ kind: "cancel_all", incidentId: "inc-1" }],
        notifyRecovery: true,
      },
    ],
  });
});

test("recovery is idempotent: nothing to close means no recovery message", () => {
  const done = incident({ status: "resolved", resolvedAt: 5 });
  assert.deepEqual(rec({ incidents: [done] }), { closed: [], notifyRecovery: false, skipped: null });
  assert.deepEqual(rec({ incidents: [] }), { closed: [], notifyRecovery: false, skipped: null });
});

test("failed and no_data rounds close nothing", () => {
  assert.deepEqual(rec({ round: cloudRound(8_000_000, "FFF") }), { closed: [], notifyRecovery: false, skipped: "not_recovered" });
  assert.deepEqual(rec({ round: cloudRound(8_000_000, "xxx") }), { closed: [], notifyRecovery: false, skipped: "not_recovered" });
});

test("Q-25: which success closes - any location, all locations, or not a failing quorum", () => {
  const closes = (policy: CloseParams["recoveryPolicy"], spec: string, q = quorumParams()) =>
    rec({ round: cloudRound(8_000_000, spec), params: { ...params, recoveryPolicy: policy }, quorum: q }).closed.length;
  assert.equal(closes("any_location", ".FF"), 1);
  assert.equal(closes("all_locations", ".FF"), 0);
  assert.equal(closes("all_locations", "..."), 1);
  assert.equal(closes("all_locations", "..x"), 1);
  assert.equal(closes("all_locations", "xxx"), 0);
  assert.equal(closes("not_failing_quorum", ".FF"), 0); // 2 failing = quorum still confirmed
  assert.equal(closes("not_failing_quorum", "..F"), 1);
  assert.equal(closes("not_failing_quorum", "F.x"), 1); // a single failure is not a confirmed failure
  assert.equal(closes("not_failing_quorum", "Fxx"), 0); // no success at all
  assert.equal(closes("any_location", "..x", quorumParams({ offlineLocations: new Set(["l0", "l1"]) })), 0);
});

test("I8: a round not newer than the last processed one, or older than the record, closes nothing", () => {
  assert.equal(rec({ lastProcessedAt: 8_000_000 }).skipped, "stale_result");
  assert.equal(rec({ lastProcessedAt: 8_000_000 }).closed.length, 0);
  assert.equal(rec({ round: cloudRound(999_999, "...") }).closed.length, 0);
  assert.equal(rec({ round: cloudRound(1_000_000, "...") }).closed.length, 1);
  assert.equal(rec({ at: NaN }).skipped, "invalid_input");
});

test("only records of this check and environment are closed; acknowledged ones too", () => {
  const list: Incident[] = [
    incident({ id: "a", status: "acknowledged" }),
    incident({ id: "b", envId: "stage" }),
    incident({ id: "c", rootCheckId: "chk-2" }),
    incident({ id: "d", kind: "agent_offline", rootCheckId: null, agentId: "ag" }),
  ];
  assert.deepEqual(rec({ incidents: list }).closed.map((c) => c.incidentId), ["a"]);
});

test("closing a triggered record can set acked_at (parameter)", () => {
  const r = rec({ params: { ...params, ackOnResolve: "set_resolved_at" } });
  assert.equal(r.closed[0]?.patch.ackedAt, AT);
});

test("per-record recovery: maintenance records follow the parameter, the others still notify", () => {
  const muted = incident({ id: "m", maintenance: true });
  const loud = incident({ id: "l" });
  const off = rec({ incidents: [muted, loud] });
  assert.deepEqual(off.closed.map((c) => [c.incidentId, c.notifyRecovery]), [["m", false], ["l", true]]);
  assert.equal(off.notifyRecovery, true);
  const onlyMuted = rec({ incidents: [muted] });
  assert.deepEqual([onlyMuted.closed.length, onlyMuted.notifyRecovery], [1, false]);
  const sent = rec({ incidents: [muted], params: { ...params, recoveryForMaintenance: true } });
  assert.deepEqual([sent.closed[0]?.notifyRecovery, sent.notifyRecovery], [true, true]);
});

const orphan = (over: Partial<Parameters<typeof decideOrphanClosures>[0]> = {}) =>
  decideOrphanClosures({ at: 100 * DAY_MS, orphanDays: 7, candidates: [], ackOnResolve: "leave_null", ...over });

test("orphans close after the given number of days, not before", () => {
  const since = 1_000_000;
  const cand = [{ incident: incident(), orphanedSince: since }];
  assert.deepEqual(orphan({ at: since + 7 * DAY_MS - 1, candidates: cand }), { status: "ok", closed: [] });
  const r = orphan({ at: since + 7 * DAY_MS, candidates: cand });
  assert.equal(r.status === "ok" && r.closed.length, 1);
  if (r.status !== "ok") return;
  assert.deepEqual(r.closed[0]?.events, [{ type: "resolved", at: since + 7 * DAY_MS, actorId: null, data: { reason: "orphaned", mttrMs: since + 7 * DAY_MS - 1_000_000 } }]);
  assert.equal(r.closed[0]?.notifyRecovery, false);
});

test("orphans: existing checks and resolved records are ignored; bad numbers fail closed with a typed result", () => {
  assert.deepEqual(orphan({ candidates: [{ incident: incident(), orphanedSince: null }] }), { status: "ok", closed: [] });
  assert.deepEqual(orphan({ candidates: [{ incident: incident({ status: "resolved" }), orphanedSince: 0 }] }), { status: "ok", closed: [] });
  assert.deepEqual(orphan({ candidates: [{ incident: incident(), orphanedSince: NaN }] }), { status: "ok", closed: [] });
  assert.deepEqual(orphan({ candidates: [{ incident: incident(), orphanedSince: undefined as unknown as number }] }), { status: "ok", closed: [] });
  const c = [{ incident: incident(), orphanedSince: 0 }];
  for (const orphanDays of [0, -1, NaN, undefined as unknown as number]) {
    assert.deepEqual(orphan({ orphanDays, candidates: c }), { status: "invalid_params" });
  }
  assert.deepEqual(orphan({ at: NaN, candidates: c }), { status: "invalid_params" });
});
