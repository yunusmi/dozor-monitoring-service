// Rounds (core/incidents quorum.ts Round) as the engine stores them in check_rounds. Pure.
//
// Where a round row comes from (T-050 decision, found during T-035): the scheduler runs as dozor_system, which may not insert into
// check_rounds, and it never reads what a check expects. The round is created by the incident engine in the transaction of the FIRST
// result of the round (dozor_app, tenant scope), with the expected locations of the check at that moment and its deadline. A round in
// which no location reported at all is never created: it would be blind, and a blind round takes no place in the flapping window.
import { type ExpectedLocation, heartbeatRoundDeadline, MAX_ROUND_SPAN_MS, type Round } from '@dozor/core/incidents';
import { CLOUD_REGIONS } from '@dozor/contracts/common';
import { HEARTBEAT_LOCATION } from '../checks/heartbeat/rules.ts';

/** Every known cloud region: the working locations of an engine that was given none (before T-546). */
export const ALL_CLOUD_LOCATIONS: ReadonlySet<string> = new Set(CLOUD_REGIONS);
const AGENT = /^agent:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** The agent id of an agent location, or null. */
export function agentOf(location: string): string | null {
  return AGENT.exec(location)?.[1] ?? null;
}

/**
 * Who is expected to report in a round: every working cloud location (`working`, CLOUD_LOCATIONS of the installation, T-546) and every
 * agent the check runs from. A cloud location outside `working` has no probe and is never waited for (DZ-30: a check created with
 * fra and hel on an installation that runs only fra). An agent that is offline when the round is created is expected as offline
 * (nobody waits for it, whatever it reports is no_data). Unknown entries are skipped.
 */
export function expectedLocations(
  runFrom: readonly string[],
  offlineAgents: ReadonlySet<string>,
  working: ReadonlySet<string> = ALL_CLOUD_LOCATIONS,
): ExpectedLocation[] {
  const out: ExpectedLocation[] = [];
  for (const location of new Set(runFrom)) {
    if (ALL_CLOUD_LOCATIONS.has(location)) {
      if (working.has(location)) out.push({ location, source: 'cloud', offline: false });
    }
    else {
      const agent = agentOf(location);
      if (agent !== null) out.push({ location, source: 'agent', offline: offlineAgents.has(agent) });
    }
  }
  return out;
}

/**
 * An undecided stored round as the engine judges it with the working locations (T-546): a cloud location outside `working` is not waited
 * for, also in a round created before the list changed or by a worker with another list (a location that lost its probe during a
 * failure). A decided round is read only by its instant and verdict and stays as it is. A round that would keep nobody stays as stored
 * (it goes blind at its deadline, as before; core refuses a round without an expected location).
 */
export function withWorkingLocations(round: Round, working: ReadonlySet<string>): Round {
  if (round.verdict !== null) return round;
  const kept = round.expected.filter((e) => e.source !== 'cloud' || working.has(e.location));
  return kept.length === round.expected.length || kept.length === 0 ? round : { ...round, expected: kept };
}

/**
 * Who is expected in a round of a heartbeat check: its one location `heartbeat` (the heartbeat sweep writes it). As an agent-like
 * location: without clouds there is no quorum and the one location confirms (core quorum.ts), whatever min_locations says.
 */
export const HEARTBEAT_EXPECTED: readonly ExpectedLocation[] = Object.freeze([
  Object.freeze({ location: HEARTBEAT_LOCATION, source: 'agent' as const, offline: false }),
]);

/** What a round of a check is created with; null: no valid round can be created (a heartbeat without a valid grace). */
export interface RoundPlan {
  readonly expected: readonly ExpectedLocation[];
  readonly deadlineAt: number;
}

/**
 * The round of a heartbeat check at fire `at`: deadline = fire + grace + settle + sweep margin (core heartbeatRoundDeadline), so the
 * missed result of the sweep is judged before the round goes blind. Null for a grace that is missing or out of range.
 */
export function heartbeatRound(at: number, graceMin: number | null): RoundPlan | null {
  if (graceMin === null) return null;
  const deadlineAt = heartbeatRoundDeadline(at, graceMin);
  return deadlineAt === null ? null : { expected: HEARTBEAT_EXPECTED, deadlineAt };
}

/**
 * The deadline of a round: a job of the round may start until the next slot (its expiry, see schedule/slots.ts), run for its timeout
 * and then be written. Never more than core allows.
 */
export function roundDeadline(at: number, intervalS: number, timeoutMs: number, slackMs: number): number {
  return at + Math.min(intervalS * 1000 + timeoutMs + slackMs, MAX_ROUND_SPAN_MS);
}

/**
 * The history core needs for the round `targetAt` (round.ts RoundInput.rounds): going back from it until max(n, m) rounds that are not
 * blind are held (an undecided one counts: it may hold a failure), at most `max` rounds. `rounds` are oldest -> newest and end with the
 * target.
 */
export function trimHistory(rounds: readonly Round[], needed: number, max: number): Round[] {
  const out: Round[] = [];
  let counted = 0;
  for (let i = rounds.length - 1; i >= 0 && out.length < max; i -= 1) {
    const round = rounds[i];
    if (round === undefined) continue;
    out.push(round);
    if (round.verdict !== 'blind') counted += 1;
    // The target itself is the newest; the window looks back from it.
    if (counted >= needed) break;
  }
  return out.reverse();
}
