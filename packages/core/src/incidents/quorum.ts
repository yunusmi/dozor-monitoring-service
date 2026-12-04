import { DAY_MS, isBool, isCount, isFiniteNumber, isId, isNullOr, MAX_CLOCK_SKEW_MS, MINUTE_MS, oneOf } from './types.ts';

export type RunOutcome = 'ok' | 'fail' | 'no_data';
export type LocationSource = 'cloud' | 'agent';

// Stream contract. The scheduler creates one Round per scheduled tick of a check in an environment and freezes in it who is
// expected to report and until when. A round is complete when every expected location has reported (an explicit no_data is
// a report) or when the deadline has passed. Until then it decides nothing and does not consume its instant.
// Who closes a round: whoever stores the last expected result calls decideRound; when a location stays silent, a timer at
// `deadlineAt` does. Flapping counts rounds, the quorum is judged inside a round, one verdict opens or closes.
export interface ExpectedLocation {
  readonly location: string;
  readonly source: LocationSource;
  // The agent was declared offline while the round was open: nobody waits for it and whatever it reported is no_data.
  readonly offline: boolean;
}

export interface LocationResult {
  readonly location: string;
  readonly outcome: RunOutcome;
}

export interface Round {
  // The scheduled instant; identifies the round of the check and environment.
  readonly at: number;
  // From this instant on a location that has not reported counts as no_data. At most MAX_ROUND_SPAN_MS after `at`.
  readonly deadlineAt: number;
  readonly expected: readonly ExpectedLocation[];
  // Results of locations that are not expected are ignored; any number of them, they are read in one pass.
  readonly results: readonly LocationResult[];
  // The verdict stored when the round was decided (RoundDecision.judged.verdict, written in the same transaction as the
  // cursor), null while it is not decided. A decided round is never judged again: a result that arrives after the decision
  // changes neither the decision nor the flapping window of later rounds.
  readonly verdict: RoundVerdict | null;
}

// A heartbeat round is created at the instant the job should have run and waits for its grace time and for the result of
// the heartbeat sweep: Round.at = the fire instant, deadlineAt = heartbeatRoundDeadline(fire, grace). The longest grace
// (contracts check-config grace_min) is 1440 minutes, plus the clock skew. A round open longer than this is broken.
export const MAX_ROUND_SPAN_MS = DAY_MS + MAX_CLOCK_SKEW_MS;

// The heartbeat sweep judges fire F only HEARTBEAT_SETTLE_MS after F + grace (a signal stamped before the deadline may commit
// just after it), then needs its tick, its claim and the evaluation to write the result. A round with deadlineAt = F + grace
// would be judged blind before its result can exist, so the deadline waits for both. The settle time must not be shorter than
// the sweep's own (apps/worker checks/heartbeat/rules.ts SETTLE_MS).
export const HEARTBEAT_SETTLE_MS = 5_000;
export const HEARTBEAT_SWEEP_MARGIN_MS = 60_000;
export const MAX_HEARTBEAT_GRACE_MIN = 1440;

// The deadline of the heartbeat round of fire `fireAt`: fire + grace + settle + sweep margin (F + grace + 65 s), within
// MAX_ROUND_SPAN_MS for every grace up to MAX_HEARTBEAT_GRACE_MIN. Null for a fire instant that is not a finite number or a
// grace outside 0..MAX_HEARTBEAT_GRACE_MIN minutes: the caller has no valid round to create (nothing here guesses one).
export function heartbeatRoundDeadline(fireAt: number, graceMin: number): number | null {
  if (!isFiniteNumber(fireAt) || !isFiniteNumber(graceMin) || graceMin < 0 || graceMin > MAX_HEARTBEAT_GRACE_MIN) return null;
  return fireAt + graceMin * MINUTE_MS + HEARTBEAT_SETTLE_MS + HEARTBEAT_SWEEP_MARGIN_MS;
}

// Q-55, open: what a location that did not report says when the round did not confirm the failure. Under every reading a
// round is also blind when nobody reported, and when a blocked quorum (fewer locations than min_locations) has a failure.
//  - "too_few_or_could_confirm": the round is blind when fewer locations reported than the quorum needs, or when the
//    silent ones could have confirmed the failure. Never closes on partial evidence; an incident may stay open while a
//    location stays silent (the round says "blind").
//  - "could_confirm": blind only when the silent ones could have confirmed the failure.
//  - "not_counted": a silent location is simply not counted (the letter of Q-43). A location that drops out now and then
//    during a 2-of-3 failure closes and reopens the incident.
export type WhenSilent = 'too_few_or_could_confirm' | 'could_confirm' | 'not_counted';

// What to do when fewer locations are selected than min_locations (e.g. 1 selected, min 2); always reported as misconfigured.
//  - "block": the quorum can never be met, the incident is not opened.
//  - "use_available": the quorum is lowered to the number of selected locations.
export type UnderProvisionedPolicy = 'block' | 'use_available';

// Q-41, only for checks that run both from clouds and from agents (an agent-only check is confirmed by any of its agents):
//  - "confirms_alone": one failing agent confirms the failure even when all clouds are OK.
//  - "counts_as_location": an agent is one more location towards min_locations.
//  - "never_confirms": only clouds confirm.
export type AgentWithClouds = 'confirms_alone' | 'counts_as_location' | 'never_confirms';

export interface QuorumParams {
  readonly minLocations: number;
  readonly underProvisioned: UnderProvisionedPolicy;
  readonly agentWithClouds: AgentWithClouds;
  readonly whenSilent: WhenSilent; // Q-55
}

// fail: confirmed by the required number of distinct locations. unconfirmed: somebody failed, too few to confirm.
// ok: nobody failed. blind: the round cannot tell (see WhenSilent).
// Under "too_few_or_could_confirm" and "could_confirm", for a fixed set of failing locations and any pattern of missing
// reports, "fail" and "ok"/"unconfirmed" exclude each other: the rule is monotone in the failing locations, and a missing
// location may turn a round blind but never healthy. "not_counted" gives that up on purpose.
export type RoundVerdict = 'fail' | 'unconfirmed' | 'ok' | 'blind';

export interface JudgedRound {
  readonly status: 'judged';
  readonly verdict: RoundVerdict;
  readonly required: number;
  // Distinct locations.
  readonly failing: number;
  readonly reporting: number;
  readonly missing: number;
  readonly misconfigured: boolean;
}

export type RoundJudgement =
  | JudgedRound
  | { readonly status: 'pending'; readonly decideAt: number }
  | { readonly status: 'invalid'; readonly field: string };

export const MAX_LOCATIONS = 64;

export function invalidQuorumField(p: QuorumParams): string | null {
  if (!isCount(p.minLocations, 1)) return 'quorum.minLocations';
  if (!oneOf(p.underProvisioned, 'block', 'use_available')) return 'quorum.underProvisioned';
  if (!oneOf(p.agentWithClouds, 'confirms_alone', 'counts_as_location', 'never_confirms')) return 'quorum.agentWithClouds';
  if (!oneOf(p.whenSilent, 'too_few_or_could_confirm', 'could_confirm', 'not_counted')) return 'quorum.whenSilent';
  return null;
}

export const isVerdict = (v: unknown): v is RoundVerdict => oneOf(v, 'fail', 'unconfirmed', 'ok', 'blind');

export function invalidRoundField(r: Round): string | null {
  if (!isFiniteNumber(r.at)) return 'round.at';
  if (!isFiniteNumber(r.deadlineAt) || r.deadlineAt < r.at || r.deadlineAt - r.at > MAX_ROUND_SPAN_MS) return 'round.deadlineAt';
  if (!isNullOr(r.verdict, isVerdict)) return 'round.verdict';
  if (r.verdict !== null) return null; // decided: only its instant and its verdict are read
  const validExpected = (e: ExpectedLocation): boolean =>
    isId(e.location) && oneOf(e.source, 'cloud', 'agent') && isBool(e.offline);
  if (r.expected.length < 1 || r.expected.length > MAX_LOCATIONS || !r.expected.every(validExpected)) return 'round.expected';
  if (new Set(r.expected.map((e) => e.location)).size !== r.expected.length) return 'round.expected';
  const validResult = (x: LocationResult): boolean => isId(x?.location) && oneOf(x.outcome, 'ok', 'fail', 'no_data');
  return r.results.every(validResult) ? null : 'round.results';
}

interface Seen {
  readonly source: LocationSource;
  readonly reported: boolean;
  readonly outcome: RunOutcome;
}

// One entry per distinct location, in one pass over the results. A location reported twice counts once; when the reports
// disagree, a failure wins over an ok and an ok over no_data, whatever the order of arrival.
function seenLocations(round: Round): Seen[] {
  const rank: Readonly<Record<RunOutcome, number>> = { no_data: 0, ok: 1, fail: 2 };
  const best = new Map<string, RunOutcome>();
  for (const r of round.results) {
    const before = best.get(r.location);
    if (before === undefined || rank[r.outcome] > rank[before]) best.set(r.location, r.outcome);
  }
  return round.expected.map((e) => {
    const outcome = e.offline ? undefined : best.get(e.location);
    return { source: e.source, reported: e.offline || outcome !== undefined, outcome: outcome ?? 'no_data' };
  });
}

interface Counts {
  readonly cloud: number;
  readonly agent: number;
}

export function judgeRound(round: Round, now: number, params: QuorumParams): RoundJudgement {
  const field = invalidQuorumField(params) ?? invalidRoundField(round) ?? (isFiniteNumber(now) ? null : 'at');
  if (field !== null) return { status: 'invalid', field };
  const locations = seenLocations(round);
  if (now < round.deadlineAt && locations.some((l) => !l.reported)) return { status: 'pending', decideAt: round.deadlineAt };

  const count = (...outcomes: RunOutcome[]): Counts => {
    const of = (s: LocationSource): number => locations.filter((l) => l.source === s && outcomes.includes(l.outcome)).length;
    return { cloud: of('cloud'), agent: of('agent') };
  };
  const all = count('ok', 'fail', 'no_data');
  const failing = count('fail');
  const missing = count('no_data');
  const mode = params.agentWithClouds;
  const agentOnly = all.cloud === 0;
  // The locations the quorum is counted over. Without clouds there is no quorum: any agent confirms.
  const inQuorum = (c: Counts): number => (agentOnly ? c.agent : mode === 'counts_as_location' ? c.cloud + c.agent : c.cloud);
  const selected = inQuorum(all);
  const misconfigured = !agentOnly && selected < params.minLocations;
  const blocked = misconfigured && params.underProvisioned === 'block';
  const required = agentOnly ? 1 : misconfigured && !blocked ? selected : params.minLocations;
  // A blocked quorum requires more locations than there are, so it is never met.
  const confirms = (c: Counts): boolean => inQuorum(c) >= required || (mode === 'confirms_alone' && c.agent >= 1);

  const silent = params.whenSilent;
  const nobodyReported = missing.cloud + missing.agent === locations.length;
  const tooFewReported = inQuorum(count('ok', 'fail')) < Math.min(required, selected);
  const missingCouldConfirm = confirms({ cloud: failing.cloud + missing.cloud, agent: failing.agent + missing.agent });
  // The quorum cannot be met at all, so "not confirmed" would say nothing about the check.
  const cannotJudge = blocked && inQuorum(failing) > 0;
  const blind =
    nobodyReported ||
    cannotJudge ||
    (silent !== 'not_counted' && missingCouldConfirm) ||
    (silent === 'too_few_or_could_confirm' && tooFewReported);
  const verdict = confirms(failing) ? 'fail' : blind ? 'blind' : failing.cloud + failing.agent > 0 ? 'unconfirmed' : 'ok';
  return {
    status: 'judged',
    verdict,
    required,
    failing: failing.cloud + failing.agent,
    reporting: locations.length - missing.cloud - missing.agent,
    missing: missing.cloud + missing.agent,
    misconfigured,
  };
}
