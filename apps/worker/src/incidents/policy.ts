// The escalation policy of a new incident (Q-56 = A: copied into the incident when it opens) and the wait after its step 0, which
// core/incidents arms the timer with. The rules are the ONE copy of @dozor/database/incidents (T-240), shared with apps/api (whose
// manual incidents may have no service or check kind: chooseBinding takes nulls). The store reads the rows.
export {
  ADMINS_POLICY_ID,
  adminsCopy,
  type BindingMatch,
  type BindingRow,
  chooseBinding,
  gapAfterStepZero,
  NO_GAP,
  type OpeningPolicy,
  openingPolicy,
  type PolicyRows,
  toCoreTarget,
} from '@dozor/database/incidents';
