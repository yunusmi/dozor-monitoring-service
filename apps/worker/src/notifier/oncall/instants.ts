// The plausible range of an instant in an outbox payload (T-212: the decision instant of an incident message; T-328: the instants of
// the scheduled sends). Since T-240 the bounds are defined once in @dozor/contracts/incidents (the API's incident writers check their
// payloads with the same schema); this module re-exports them, and core/payload.ts re-exports them again, which is where every writer
// of this app reads them from.
//
// Why a module of its own: core/payload.ts reads the scheduled payloads of digest/payload.ts (T-340), and digest/payload.ts needs these
// bounds too. Both import them from here, so there is no import cycle: digest/payload.ts never imports core/payload.ts, and no module
// may be evaluated with the bindings of another still unset, whichever is loaded first (`payload.cycle.test.ts` of this folder checks
// both orders).

/** 2020-01-01 .. 2100-01-01 (epoch ms); the writers use the same bound (isDecisionAt). */
export { DECISION_AT_MAX, DECISION_AT_MIN } from '@dozor/contracts/incidents';
