// The plausible range of an instant in an outbox payload (T-212: the decision instant of an incident message; T-328: the instants of
// the scheduled sends). Defined here, in a module without imports, and re-exported by core/payload.ts, which is where every writer
// reads them from.
//
// Why not in core/payload.ts itself: core/payload.ts reads the scheduled payloads of digest/payload.ts (T-340), and digest/payload.ts
// needs these bounds too. Both import them from here, so there is no import cycle: digest/payload.ts never imports core/payload.ts, and
// no module may be evaluated with the bindings of another still unset, whichever is loaded first (`payload.cycle.test.ts` of this
// folder checks both orders).

/** 2020-01-01 .. 2100-01-01 (epoch ms); the writers use the same bound (core/payload.ts isDecisionAt). */
export const DECISION_AT_MIN = Date.UTC(2020, 0, 1);
export const DECISION_AT_MAX = Date.UTC(2100, 0, 1);
