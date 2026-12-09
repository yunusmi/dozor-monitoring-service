// The plausible range of an instant in an outbox payload (T-212: the decision instant of an incident message; T-328: the instants of
// the scheduled sends). Defined here, in a module without imports, and re-exported by core/payload.ts, which is where every writer
// reads them from.
//
// Why not in core/payload.ts itself: core/payload.ts reads the scheduled payloads of digest/payload.ts (T-340), and digest/payload.ts
// reads these bounds from core/payload.ts, an import cycle. A re-export resolves to the module that defines the binding, and this
// module is evaluated before digest/payload.ts (core/payload.ts imports it first), so the bounds are set whichever module of the cycle
// is loaded first (the test `payload.cycle.test.ts` of this folder loads core/payload.ts first).

/** 2020-01-01 .. 2100-01-01 (epoch ms); the writers use the same bound (core/payload.ts isDecisionAt). */
export const DECISION_AT_MIN = Date.UTC(2020, 0, 1);
export const DECISION_AT_MAX = Date.UTC(2100, 0, 1);
