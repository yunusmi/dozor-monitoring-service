import { isBool, isCount, isFiniteNumber, isId, oneOf } from './types.ts';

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
  // From this instant on a location that has not reported counts as no_data.
  readonly deadlineAt: number;
  readonly expected: readonly ExpectedLocation[];
  // Results of locations that are not expected are ignored.
  readonly results: readonly LocationResult[];
}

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
}

// fail: confirmed by the required number of distinct locations. unconfirmed: somebody failed, too few to confirm.
// ok: nobody failed. blind: too few locations reported to tell, or the missing ones could have confirmed the failure.
// For a fixed set of failing locations and any pattern of missing reports, "fail" and "ok"/"unconfirmed" exclude each other:
// the rule is monotone in the failing locations, and a missing location may turn a round blind but never healthy.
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
export const MAX_RESULTS = 1024;

export function invalidQuorumField(p: QuorumParams): string | null {
  if (!isCount(p.minLocations, 1)) return 'quorum.minLocations';
  if (!oneOf(p.underProvisioned, 'block', 'use_available')) return 'quorum.underProvisioned';
  if (!oneOf(p.agentWithClouds, 'confirms_alone', 'counts_as_location', 'never_confirms')) return 'quorum.agentWithClouds';
  return null;
}

function invalidRoundField(r: Round): string | null {
  if (!isFiniteNumber(r.at)) return 'round.at';
  if (!isFiniteNumber(r.deadlineAt) || r.deadlineAt < r.at) return 'round.deadlineAt';
  const validExpected = (e: ExpectedLocation): boolean =>
    isId(e.location) && oneOf(e.source, 'cloud', 'agent') && isBool(e.offline);
  if (r.expected.length < 1 || r.expected.length > MAX_LOCATIONS || !r.expected.every(validExpected)) return 'round.expected';
  if (new Set(r.expected.map((e) => e.location)).size !== r.expected.length) return 'round.expected';
  const validResult = (x: LocationResult): boolean => isId(x.location) && oneOf(x.outcome, 'ok', 'fail', 'no_data');
  return r.results.length > MAX_RESULTS || !r.results.every(validResult) ? 'round.results' : null;
}

interface Seen {
  readonly source: LocationSource;
  readonly reported: boolean;
  readonly outcome: RunOutcome;
}

// One entry per distinct location. A location reported twice counts once; when the reports disagree, a failure wins over an
// ok and an ok over no_data, whatever the order of arrival.
function seenLocation(e: ExpectedLocation, results: readonly LocationResult[]): Seen {
  const own = e.offline ? [] : results.filter((r) => r.location === e.location).map((r) => r.outcome);
  const outcome = own.includes('fail') ? 'fail' : own.includes('ok') ? 'ok' : 'no_data';
  return { source: e.source, reported: e.offline || own.length > 0, outcome };
}

interface Counts {
  readonly cloud: number;
  readonly agent: number;
}

export function judgeRound(round: Round, now: number, params: QuorumParams): RoundJudgement {
  const field = invalidQuorumField(params) ?? invalidRoundField(round) ?? (isFiniteNumber(now) ? null : 'at');
  if (field !== null) return { status: 'invalid', field };
  const locations = round.expected.map((e) => seenLocation(e, round.results));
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
  // A blocked quorum requires more locations than there are, so it is never met.
  // The locations the quorum is counted over. Without clouds there is no quorum: any agent confirms.
  const inQuorum = (c: Counts): number => (agentOnly ? c.agent : mode === 'counts_as_location' ? c.cloud + c.agent : c.cloud);
  const selected = inQuorum(all);
  const misconfigured = !agentOnly && selected < params.minLocations;
  const blocked = misconfigured && params.underProvisioned === 'block';
  const required = agentOnly ? 1 : misconfigured && !blocked ? selected : params.minLocations;
  const confirms = (c: Counts): boolean =>
    inQuorum(c) >= required || (mode === 'confirms_alone' && c.agent >= 1);

  const tooFewReported = inQuorum(count('ok', 'fail')) < Math.min(required, selected);
  const missingCouldConfirm = confirms({ cloud: failing.cloud + missing.cloud, agent: failing.agent + missing.agent });
  // The quorum cannot be met at all, so "not confirmed" would say nothing about the check.
  const cannotJudge = blocked && inQuorum(failing) > 0;
  const verdict = confirms(failing)
    ? 'fail'
    : tooFewReported || missingCouldConfirm || cannotJudge
      ? 'blind'
      : failing.cloud + failing.agent > 0
        ? 'unconfirmed'
        : 'ok';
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
