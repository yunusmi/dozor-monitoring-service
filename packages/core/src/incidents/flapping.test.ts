import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateFlapping } from "./flapping.ts";
import type { RunOutcome } from "./flapping.ts";
import { evaluateRound } from "./quorum.ts";
import type { LocationResult } from "./quorum.ts";
import { cloudRound, quorumParams } from "./fixtures.ts";

const p = (window: "lastM" | "consecutive") => ({ n: 2, m: 3, window }) as const;
const run = (s: string): RunOutcome[] => [...s].map((c) => (c === "F" ? "fail" : c === "." ? "ok" : "no_data"));

test("2 of 3: non-consecutive failures trip in lastM but not in consecutive (Q-04)", () => {
  assert.deepEqual(evaluateFlapping(run("F.F"), p("lastM")), { status: "tripped", failures: 2, considered: 3 });
  assert.deepEqual(evaluateFlapping(run("F.F"), p("consecutive")), { status: "not_tripped", failures: 1, considered: 2 });
});

test("two failures in a row trip in both modes", () => {
  assert.equal(evaluateFlapping(run(".FF"), p("lastM")).status, "tripped");
  assert.equal(evaluateFlapping(run(".FF"), p("consecutive")).status, "tripped");
});

test("only the last M results count in lastM", () => {
  assert.deepEqual(evaluateFlapping(run("FF..."), p("lastM")), { status: "not_tripped", failures: 0, considered: 3 });
});

test("fewer results than N never trip", () => {
  assert.equal(evaluateFlapping(run("F"), p("lastM")).status, "not_tripped");
  assert.equal(evaluateFlapping(run("F"), p("consecutive")).status, "not_tripped");
  assert.equal(evaluateFlapping([], p("lastM")).status, "not_tripped");
});

test("no_data is neither failure nor success and does not take a window slot", () => {
  assert.equal(evaluateFlapping(run("FxxF"), p("consecutive")).status, "tripped");
  assert.equal(evaluateFlapping(run("xxx"), p("lastM")).status, "not_tripped");
  assert.equal(evaluateFlapping(run("Fx."), p("lastM")).status, "not_tripped");
  assert.deepEqual(evaluateFlapping(run(".xFxF"), p("lastM")), { status: "tripped", failures: 2, considered: 3 });
});

test("a success breaks the consecutive run", () => {
  assert.equal(evaluateFlapping(run("FF."), p("consecutive")).status, "not_tripped");
});

test("invalid parameters are reported, not guessed", () => {
  for (const [n, m] of [[0, 3], [4, 3], [1.5, 3], [NaN, 3], [2, undefined as unknown as number]] as const) {
    assert.deepEqual(evaluateFlapping(run("FFF"), { n, m, window: "lastM" }), { status: "invalid_params" });
  }
  assert.deepEqual(evaluateFlapping(run("FFF"), { n: 2, m: 3, window: "bogus" as unknown as "lastM" }), { status: "invalid_params" });
});

const agentFail: LocationResult = { location: "agent:a1", source: "agent", outcome: "fail" };

test("round: cloud failure needs min_locations points", () => {
  assert.deepEqual(evaluateRound(cloudRound(1, "FF."), quorumParams()), {
    outcome: "fail",
    quorum: { status: "confirmed", required: 2, failing: 2, misconfigured: false },
    rawFailing: 2,
  });
  assert.deepEqual(evaluateRound(cloudRound(1, "F.."), quorumParams()), {
    outcome: "ok",
    quorum: { status: "not_confirmed", required: 2, failing: 1, misconfigured: false },
    rawFailing: 1,
  });
});

test("round: a location without data does not count as a failure or a success", () => {
  assert.equal(evaluateRound(cloudRound(1, "Fx."), quorumParams()).outcome, "ok");
  assert.equal(evaluateRound(cloudRound(1, "FFx"), quorumParams()).outcome, "fail");
  assert.deepEqual(evaluateRound(cloudRound(1, "xxx"), quorumParams()).outcome, "no_data");
  assert.deepEqual(evaluateRound({ at: 1, results: [] }, quorumParams()).outcome, "no_data");
});

test("round: an agent is one vantage point, not subject to the quorum", () => {
  const r = evaluateRound({ at: 1, results: [agentFail] }, quorumParams({ selectedCloudLocations: 0 }));
  assert.deepEqual(r, { outcome: "fail", quorum: { status: "confirmed", required: 1, failing: 1, misconfigured: false }, rawFailing: 1 });
});

test("round: a check with cloud regions and an agent keeps cloud failures when the agent is offline", () => {
  const results: LocationResult[] = [...cloudRound(1, "FF.").results, { ...agentFail, outcome: "no_data" }];
  assert.equal(evaluateRound({ at: 1, results }, quorumParams()).outcome, "fail");
  const viaSet = [...cloudRound(1, "FF.").results, agentFail];
  const r = evaluateRound({ at: 1, results: viaSet }, quorumParams({ offlineLocations: new Set(["agent:a1"]) }));
  assert.deepEqual(r.quorum, { status: "confirmed", required: 2, failing: 2, misconfigured: false });
});

test("round: an offline agent alone is no_data and never fails", () => {
  const r = evaluateRound({ at: 1, results: [agentFail] }, quorumParams({ selectedCloudLocations: 0, offlineLocations: new Set(["agent:a1"]) }));
  assert.equal(r.outcome, "no_data");
});

test("round: one selected location with min_locations 2 is reported and blocked under 'block'", () => {
  const r = evaluateRound(cloudRound(1, "F"), quorumParams({ selectedCloudLocations: 1 }));
  assert.deepEqual(r, { outcome: "ok", quorum: { status: "not_confirmed", required: 2, failing: 1, misconfigured: true }, rawFailing: 1 });
});

test("round: one selected location with min_locations 2 is reported and lowered under 'use_available'", () => {
  const p1 = quorumParams({ selectedCloudLocations: 1, underProvisioned: "use_available" });
  assert.deepEqual(evaluateRound(cloudRound(1, "F"), p1), {
    outcome: "fail",
    quorum: { status: "confirmed", required: 1, failing: 1, misconfigured: true },
    rawFailing: 1,
  });
  assert.equal(evaluateRound(cloudRound(1, "."), p1).outcome, "ok");
});

test("round: invalid quorum numbers fail closed with a typed result", () => {
  for (const over of [{ minLocations: 0 }, { minLocations: NaN }, { selectedCloudLocations: -1 }, { minLocations: undefined as unknown as number }]) {
    assert.deepEqual(evaluateRound(cloudRound(1, "FFF"), quorumParams(over)), {
      outcome: "no_data",
      quorum: { status: "invalid_params" },
      rawFailing: 0,
    });
  }
});
