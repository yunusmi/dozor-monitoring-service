// opening.ts and closing.ts decide single branches of a round: check results go only through decideRound (round.ts).
export * from './types.ts';
export * from './fsm.ts';
export * from './flapping.ts';
export * from './quorum.ts';
export * from './maintenance.ts';
export * from './grouping.ts';
export * from './round.ts';
export * from './escalation.ts';
export * from './notify.ts';
export * from './metrics.ts';
export * from './agent.ts';
export { decideAgentOnline, decideOrphanClosures } from './closing.ts';
export type { AgentOnlineDecision, Closure, OrphanCandidate, OrphanDecision } from './closing.ts';
export { decideRelease } from './release.ts';
export type { ReleaseDecision, ReleaseInput } from './release.ts';
export type {
  AlertUpsert,
  AlertWake,
  CheckRef,
  ExistingAlert,
  FailureContext,
  FailureOutcome,
  OpenParams,
  OwnVsGrouping,
  SeverityRaisePolicy,
} from './opening.ts';
