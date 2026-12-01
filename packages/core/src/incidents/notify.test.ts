import assert from "node:assert/strict";
import { test } from "node:test";
import { incident } from "./fixtures.ts";
import { decideRepeatNotification } from "./notify.ts";
import type { RepeatParams } from "./notify.ts";
import { expectOf, DAY_MS, MINUTE_MS } from "./types.ts";

const rp: RepeatParams = {
  cooldownMs: { warning: 15 * MINUTE_MS, critical: 5 * MINUTE_MS },
  repeatWhenAcknowledged: true,
  muteExistingDuringWindow: true,
  repeatsForDeletedCheck: "keep",
  repeatsWhileNoData: "keep",
};
const last = 1_000_000;
const dec = (over: Partial<Parameters<typeof incident>[0]>, at: number, extra: Partial<Parameters<typeof decideRepeatNotification>[1]> = {}, params = rp) =>
  decideRepeatNotification(incident(over), { at, suppressedNow: false, checkDeleted: false, checkNoData: false, params, ...extra });

test("repeat: critical 5 min, warning 15 min from last_notified_at, with the next time", () => {
  assert.deepEqual(dec({}, last + 5 * MINUTE_MS - 1), { notify: false, reason: "cooldown", nextAt: last + 5 * MINUTE_MS });
  assert.equal(dec({}, last + 5 * MINUTE_MS).notify, true);
  assert.deepEqual(dec({ severity: "warning" }, last + 10 * MINUTE_MS), { notify: false, reason: "cooldown", nextAt: last + 15 * MINUTE_MS });
  assert.equal(dec({ severity: "warning" }, last + 15 * MINUTE_MS).notify, true);
});

test("repeat: the whole decision moves last_notified_at and never started_at", () => {
  const i = incident();
  assert.deepEqual(dec({}, last + 10 * MINUTE_MS), {
    notify: true,
    patch: { lastNotifiedAt: last + 10 * MINUTE_MS },
    expect: expectOf(i),
    events: [{ type: "notified", at: last + 10 * MINUTE_MS, actorId: null, data: { reason: "repeat" } }],
  });
});

test("repeat: never notified yet; resolved; maintenance label", () => {
  assert.equal(dec({ lastNotifiedAt: null }, 1).notify, true);
  assert.deepEqual(dec({ status: "resolved" }, last + DAY_MS), { notify: false, reason: "resolved", nextAt: null });
  assert.deepEqual(dec({ maintenance: true }, last + DAY_MS), { notify: false, reason: "maintenance", nextAt: null });
});

test("repeat: a window mutes an incident opened before it only by parameter (Q-29)", () => {
  assert.deepEqual(dec({}, last + DAY_MS, { suppressedNow: true }), { notify: false, reason: "window", nextAt: null });
  assert.equal(dec({}, last + DAY_MS, { suppressedNow: true }, { ...rp, muteExistingDuringWindow: false }).notify, true);
});

test("repeat: acknowledged, deleted check, no_data - each is a parameter", () => {
  assert.equal(dec({ status: "acknowledged" }, last + DAY_MS).notify, true);
  assert.deepEqual(dec({ status: "acknowledged" }, last + DAY_MS, {}, { ...rp, repeatWhenAcknowledged: false }), { notify: false, reason: "acknowledged", nextAt: null });
  assert.equal(dec({}, last + DAY_MS, { checkDeleted: true }).notify, true);
  assert.deepEqual(dec({}, last + DAY_MS, { checkDeleted: true }, { ...rp, repeatsForDeletedCheck: "mute" }), { notify: false, reason: "deleted_check", nextAt: null });
  assert.equal(dec({}, last + DAY_MS, { checkNoData: true }).notify, true);
  assert.deepEqual(dec({}, last + DAY_MS, { checkNoData: true }, { ...rp, repeatsWhileNoData: "mute" }), { notify: false, reason: "no_data", nextAt: null });
});

test("repeat: invalid numbers fail closed", () => {
  const bad = { notify: false, reason: "invalid_params", nextAt: null };
  assert.deepEqual(dec({}, NaN), bad);
  for (const cooldownMs of [{ warning: 0, critical: 1 }, { warning: 1, critical: NaN }, { warning: 1, critical: undefined as unknown as number }]) {
    assert.deepEqual(dec({}, last + DAY_MS, {}, { ...rp, cooldownMs }), bad);
  }
});
