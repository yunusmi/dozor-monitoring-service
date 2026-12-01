import assert from "node:assert/strict";
import { test } from "node:test";
import { findDeployLink, meanMs, timeToAck, timeToResolve } from "./metrics.ts";
import { DAY_MS, MINUTE_MS } from "./types.ts";

test("MTTA and MTTR", () => {
  assert.equal(timeToAck({ startedAt: 100, ackedAt: 400 }), 300);
  assert.equal(timeToAck({ startedAt: 100, ackedAt: null }), null);
  assert.equal(timeToResolve({ startedAt: 100, resolvedAt: 1100 }), 1000);
  assert.equal(timeToResolve({ startedAt: 100, resolvedAt: null }), null);
  assert.equal(meanMs([100, null, 300]), 200);
  assert.equal(meanMs([null]), null);
  assert.equal(meanMs([]), null);
});

const S = 10 * DAY_MS;
const deploy = (id: string, at: number, over: Partial<{ envId: string; serviceId: string }> = {}) => ({
  id,
  envId: "prod",
  serviceId: "svc-1",
  version: `v-${id}`,
  at,
  ...over,
});
const link = (deploys: ReturnType<typeof deploy>[], windowMs: number) =>
  findDeployLink({ incident: { envId: "prod", startedAt: S }, relatedServiceIds: new Set(["svc-1"]), deploys, windowMs });

test("deploy link: the whole link, with the note event", () => {
  assert.deepEqual(link([deploy("a", S - 20 * MINUTE_MS)], 30 * MINUTE_MS), {
    status: "linked",
    link: {
      deployId: "a",
      version: "v-a",
      minutesBefore: 20,
      event: { type: "note", at: S, actorId: null, data: { kind: "possible_deploy", deployId: "a", version: "v-a" } },
    },
  });
});

test("deploy link: the latest wins, whatever the input order, ties by plain id order", () => {
  const old = deploy("a", S - 25 * MINUTE_MS);
  const recent = deploy("b", S - 5 * MINUTE_MS);
  for (const list of [[old, recent], [recent, old]]) {
    const r = link(list, 30 * MINUTE_MS);
    assert.equal(r.status === "linked" && r.link.deployId, "b");
  }
  const t1 = deploy("a", S - MINUTE_MS);
  const t2 = deploy("Z", S - MINUTE_MS);
  const t3 = deploy("b", S - MINUTE_MS);
  const r = link([t1, t3, t2], 30 * MINUTE_MS);
  assert.equal(r.status === "linked" && r.link.deployId, "b");
});

test("deploy link: the window boundary is inclusive and is a parameter (Q-23)", () => {
  assert.equal(link([deploy("a", S - 30 * MINUTE_MS)], 30 * MINUTE_MS).status, "linked");
  assert.deepEqual(link([deploy("a", S - 30 * MINUTE_MS - 1)], 30 * MINUTE_MS), { status: "none" });
  assert.equal(link([deploy("a", S - 90 * MINUTE_MS)], 120 * MINUTE_MS).status, "linked");
  assert.deepEqual(link([deploy("a", S - 90 * MINUTE_MS)], 30 * MINUTE_MS), { status: "none" });
});

test("deploy link: not after the start, not another environment or an unrelated service", () => {
  assert.deepEqual(link([deploy("a", S + 1)], 30 * MINUTE_MS), { status: "none" });
  assert.equal(link([deploy("a", S)], 30 * MINUTE_MS).status, "linked");
  assert.deepEqual(link([deploy("a", S - 1, { envId: "stage" })], 30 * MINUTE_MS), { status: "none" });
  assert.deepEqual(link([deploy("a", S - 1, { serviceId: "svc-9" })], 30 * MINUTE_MS), { status: "none" });
});

test("deploy link: invalid window fails closed with a typed result", () => {
  for (const w of [0, -1, NaN, undefined as unknown as number]) {
    assert.deepEqual(link([deploy("a", S - 1)], w), { status: "invalid_params" });
  }
});
