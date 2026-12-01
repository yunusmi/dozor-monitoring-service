import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateFlapping } from "./flapping.ts";
import type { RunOutcome } from "./flapping.ts";
import { evaluateQuorum } from "./quorum.ts";

const p = (window: "lastM" | "consecutive") => ({ n: 2, m: 3, window }) as const;
const run = (s: string): RunOutcome[] =>
  [...s].map((c) => (c === "F" ? "fail" : c === "." ? "ok" : "no_data"));

test("2 of 3: non-consecutive failures trip in lastM but not in consecutive (Q-04)", () => {
  assert.equal(evaluateFlapping(run("F.F"), p("lastM")).status, "tripped");
  assert.equal(evaluateFlapping(run("F.F"), p("consecutive")).status, "not_tripped");
});

test("two failures in a row trip in both modes", () => {
  assert.equal(evaluateFlapping(run(".FF"), p("lastM")).status, "tripped");
  assert.equal(evaluateFlapping(run(".FF"), p("consecutive")).status, "tripped");
});

test("only the last M results count in lastM", () => {
  assert.equal(evaluateFlapping(run("FF..."), p("lastM")).status, "not_tripped");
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
  const r = evaluateFlapping(run(".xFxF"), p("lastM"));
  assert.deepEqual(r, { status: "tripped", failures: 2, considered: 3 });
});

test("a success breaks the consecutive run", () => {
  assert.equal(evaluateFlapping(run("FF."), p("consecutive")).status, "not_tripped");
});

test("invalid parameters are reported, not guessed", () => {
  for (const [n, m] of [[0, 3], [4, 3], [1.5, 3]] as const) {
    assert.equal(evaluateFlapping(run("FFF"), { n, m, window: "lastM" }).status, "invalid_params");
  }
});

const q = { selectedLocations: 3, failingLocations: 2, minLocations: 2, underProvisioned: "block" } as const;

test("cloud quorum: confirmed from min_locations points", () => {
  assert.equal(evaluateQuorum({ source: "cloud", ...q }).confirmed, true);
  assert.equal(evaluateQuorum({ source: "cloud", ...q, failingLocations: 1 }).confirmed, false);
});

test("agent checks are not subject to the quorum", () => {
  const r = evaluateQuorum({ source: "agent", selectedLocations: 0, failingLocations: 1, minLocations: 2, underProvisioned: "block" });
  assert.equal(r.confirmed, true);
  assert.equal(r.applicable, false);
  assert.equal(evaluateQuorum({ source: "agent", selectedLocations: 0, failingLocations: 0, minLocations: 2, underProvisioned: "block" }).confirmed, false);
});

test("one location with min_locations 2: reported and blocked under 'block'", () => {
  const r = evaluateQuorum({ source: "cloud", selectedLocations: 1, failingLocations: 1, minLocations: 2, underProvisioned: "block" });
  assert.equal(r.misconfigured, true);
  assert.equal(r.confirmed, false);
});

test("one location with min_locations 2: reported and lowered under 'use_available'", () => {
  const r = evaluateQuorum({ source: "cloud", selectedLocations: 1, failingLocations: 1, minLocations: 2, underProvisioned: "use_available" });
  assert.equal(r.misconfigured, true);
  assert.equal(r.confirmed, true);
  assert.equal(r.required, 1);
  const none = evaluateQuorum({ source: "cloud", selectedLocations: 1, failingLocations: 0, minLocations: 2, underProvisioned: "use_available" });
  assert.equal(none.confirmed, false);
});
