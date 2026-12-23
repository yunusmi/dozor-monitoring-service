// T-423 (owner answer Q-20): a check whose quorum counts fewer locations than its min_locations is shown with a warning, in K1 and in
// the list. Pure, no React.
//
// What the engine does with such a check (packages/core incidents/quorum.ts judgeRound with the interim parameters of
// apps/worker incidents/params.ts, underProvisioned 'block'): the quorum is never met, so a failure seen by the counted locations is
// never confirmed and no incident is opened (the round is "blind"; the worker logs incident.quorum_misconfigured once). Which locations
// count mirrors a round (apps/worker incidents/rounds.ts expectedLocations and core judgeRound):
//  - a cloud location is one of CLOUD_REGIONS, an agent location is `agent:<uuid>`; anything else is not expected in a round at all;
//  - without a cloud location there is no quorum (an agent-only check: any one agent confirms, whatever min_locations says);
//  - with clouds, agents count by Q-41 (open, AgentsInQuorum below).
// Not mirrored (the client does not read them): the company's alert rules, which may replace a min_locations equal to the DATA_MODEL
// default 2 (apps/worker incidents/alert-rules.ts effectiveColumns), and a pause of the cloud runs (domain_revoked).
import { CLOUD_REGIONS, DEFAULT_MIN_LOCATIONS, type StoredCheck } from './contract';
import type { Problem, UpdatePlan } from './model';

/**
 * Q-41 (open): how agents count when a check also runs from the cloud. `confirms_alone`: one failing agent confirms by itself, agents
 * are not counted towards min_locations; `counts_as_location`: an agent is one more location; `never_confirms`: only clouds confirm.
 */
export type AgentsInQuorum = 'confirms_alone' | 'counts_as_location' | 'never_confirms';

/** INTERIM: the value the engine runs with now (apps/worker incidents/params.ts quorum.agentWithClouds). Changes with the engine's. */
export const ENGINE_AGENTS_IN_QUORUM: AgentsInQuorum = 'confirms_alone';

export interface QuorumShortfall {
  /** The locations the quorum counts. */
  readonly counted: number;
  /** min_locations of the check. */
  readonly required: number;
  /** The check also runs from agents that are not counted (`confirms_alone`: a failing agent still opens an incident). */
  readonly agents: 'none' | 'confirm' | 'ignored';
}

const CLOUD: ReadonlySet<string> = new Set<string>(CLOUD_REGIONS);
const AGENT = /^agent:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Whether the check's quorum can never be met: null when it can (or there is none: a heartbeat, an agent-only check), or when
 * min_locations is not known (null for a heartbeat and a kind this client does not know). A min_locations that is not a whole number
 * of at least 1 is not a quorum the engine would run with (core refuses it): no warning is made up for it.
 */
export function quorumShortfall(kind: string, runFrom: readonly string[], minLocations: number | null, agentsInQuorum: AgentsInQuorum): QuorumShortfall | null {
  if (kind === 'heartbeat' || minLocations === null || !Number.isSafeInteger(minLocations) || minLocations < 1) return null;
  // the contract bounds the list (MAX_RUN_FROM); one linear pass with an anchored pattern whatever its length
  const unique = new Set(runFrom);
  let clouds = 0;
  let agents = 0;
  for (const location of unique) {
    if (CLOUD.has(location)) clouds += 1;
    else if (AGENT.test(location)) agents += 1;
  }
  if (clouds === 0) return null;
  const counted = agentsInQuorum === 'counts_as_location' ? clouds + agents : clouds;
  if (counted >= minLocations) return null;
  const others = agents === 0 || agentsInQuorum === 'counts_as_location' ? 'none' : agentsInQuorum === 'confirms_alone' ? 'confirm' : 'ignored';
  return { counted, required: minLocations, agents: others };
}

/**
 * K1: the min_locations the check has, or will have once saved. A new check gets the contract default. A saved one keeps what it was
 * stored with while nothing is (or can be) saved; a save that sends a min_locations (updateBody lowers it to the number of locations
 * when fewer are chosen than it asks for) shows that one.
 */
export function formMinLocations(stored: StoredCheck | null, plan: UpdatePlan | null, unchanged: boolean): number | null {
  if (stored === null) return DEFAULT_MIN_LOCATIONS;
  if (unchanged || plan === null || plan.kind !== 'send') return stored.minLocations;
  const sent = plan.body['min_locations'];
  return typeof sent === 'number' ? sent : stored.minLocations;
}

/** The warning of a shortfall, the same in K1 and in the list. */
export function quorumWarning(shortfall: QuorumShortfall): Problem {
  const params = { have: shortfall.counted, need: shortfall.required };
  switch (shortfall.agents) {
    case 'confirm':
      return { key: 'quorumShortAgents', params };
    case 'ignored':
      return { key: 'quorumShortClouds', params };
    default:
      return { key: 'quorumShort', params };
  }
}
