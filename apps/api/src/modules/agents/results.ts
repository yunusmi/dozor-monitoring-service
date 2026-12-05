// What a result of an agent means (T-071 review A and B). The contract has `ok` and a free `payload`; the agent (apps/agent
// src/results/map.ts) puts into the payload what the incident engine needs:
//   outcome        ok | fail | no_data (core/incidents); no_data never alerts
//   judges_target  false when the code is about the agent, its configuration, its limits or a policy: never a failure of the target
//   at             when the run started (ISO): a result sent late (buffered while offline) keeps its own time
// Rules, fail closed in both directions:
//   - judges_target false, or outcome no_data: no_data. An agent or configuration problem never pages on-call.
//   - outcome fail: fail. outcome ok with ok:false (contradiction): fail ("when in doubt it is the target", never hides an outage).
//   - no payload outcome (an older agent): ok ? ok : fail.
//   - `at` that cannot be read: the time the server received the result. `at` further ahead than the clocks may disagree, or older than
//     the accepted age: refused (it could not take part in a round and would only blur the history).
import { jitterMs } from '@dozor/core/checks';
import type { z } from 'zod';
import type { CheckResult } from '@dozor/contracts/agent-protocol';

export type ResultMessage = z.infer<typeof CheckResult>;
export type Outcome = 'ok' | 'fail' | 'no_data';

export interface ResultTiming {
  /** A result whose `at` is this much ahead of the server clock is refused. */
  readonly maxSkewMs: number;
  /** A result older than this is refused. */
  readonly maxAgeMs: number;
}

export interface ReadResult {
  readonly outcome: Outcome;
  readonly judgesTarget: boolean;
  /** Epoch ms of the run: the `time` of the stored row and the de-duplication key with (check_id, env_id, location). */
  readonly at: number;
  /** `at` came from the payload (false: the receive time was used). */
  readonly atFromAgent: boolean;
  readonly latencyMs: number | null;
  readonly status: number | null;
  readonly error: string | null;
}

export type Reading = { readonly ok: true; readonly result: ReadResult } | { readonly ok: false; readonly reason: 'at_in_future' | 'too_old' };

const OUTCOMES: ReadonlySet<string> = new Set(['ok', 'fail', 'no_data']);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function own(payload: Readonly<Record<string, unknown>> | null, key: string): unknown {
  return payload !== null && Object.hasOwn(payload, key) ? payload[key] : undefined;
}

export function outcomeOf(message: Pick<ResultMessage, 'ok' | 'payload'>): { outcome: Outcome; judgesTarget: boolean } {
  const payload = message.payload;
  const judges = own(payload, 'judges_target');
  const stated = own(payload, 'outcome');
  if (judges === false) return { outcome: 'no_data', judgesTarget: false };
  if (typeof stated === 'string' && OUTCOMES.has(stated)) {
    if (stated === 'no_data') return { outcome: 'no_data', judgesTarget: false };
    if (stated === 'fail' || !message.ok) return { outcome: 'fail', judgesTarget: true };
    return { outcome: 'ok', judgesTarget: true };
  }
  return { outcome: message.ok ? 'ok' : 'fail', judgesTarget: true };
}

function atOf(payload: Readonly<Record<string, unknown>> | null): number | null {
  const at = own(payload, 'at');
  if (typeof at !== 'string' || !ISO.test(at)) return null;
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? ms : null;
}

/** An HTTP status of the details of the payload (details.status), when it is one. */
function statusOf(payload: Readonly<Record<string, unknown>> | null): number | null {
  const details = own(payload, 'details');
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return null;
  const status: unknown = Object.hasOwn(details, 'status') ? Reflect.get(details, 'status') : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

export function readResult(message: ResultMessage, receivedAt: number, timing: ResultTiming): Reading {
  const stated = atOf(message.payload);
  const at = stated ?? receivedAt;
  if (at > receivedAt + timing.maxSkewMs) return { ok: false, reason: 'at_in_future' };
  if (at < receivedAt - timing.maxAgeMs) return { ok: false, reason: 'too_old' };
  const { outcome, judgesTarget } = outcomeOf(message);
  const latency = message.latency_ms;
  return {
    ok: true,
    result: {
      outcome,
      judgesTarget,
      at,
      atFromAgent: stated !== null,
      latencyMs: latency === null || !Number.isFinite(latency) ? null : Math.min(Math.max(Math.round(latency), 0), 600_000),
      status: statusOf(message.payload),
      error: outcome === 'ok' ? null : message.error === null ? null : [...message.error].slice(0, 1000).join(''),
    },
  };
}

/**
 * The round of a run at `at`: the latest point of the check's grid at or before it (apps/worker schedule/slots.ts gridAtOrBefore, the
 * same grid the cloud scheduler uses), so the results of an agent and of cloud locations of one check meet in the same round.
 */
export function roundOf(checkId: string, intervalS: number, at: number): number {
  const intervalMs = intervalS * 1000;
  const offset = jitterMs(checkId, intervalS);
  return Math.floor((at - offset) / intervalMs) * intervalMs + offset;
}

/** The location of an agent in run_from and in results (one definition, shared with the worker sweep: core agents). */
export { agentLocation } from '@dozor/core/agents';
