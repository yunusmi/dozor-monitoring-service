// Rows of the incident tables as core/incidents reads them, and the statements that write its decisions. The shared ones (columns,
// toIncident, the conditional UPDATE, the events INSERT) live in @dozor/database/incidents (T-240), the ONE copy apps/api writes with
// too. Pure: no database here.
import type { Round, RoundVerdict } from '@dozor/core/incidents';
import { type IncidentRow, ms } from '@dozor/database/incidents';

export {
  changeStatement,
  columnList,
  columnValue,
  eventsStatement,
  INCIDENT_COLUMN_NAMES,
  INCIDENT_COLUMNS,
  INCIDENT_NULLS,
  ms,
  nullsFor,
  PATCH_COLUMNS,
  type Statement,
  toIncident,
} from '@dozor/database/incidents';

// ---- rounds ------------------------------------------------------------------------------------------------------------------

/** A stored round with the results of its locations (the results only matter while it is undecided). */
export function toRound(row: IncidentRow, results: Round['results']): Round {
  return {
    at: ms(row['at']) ?? Number.NaN,
    deadlineAt: ms(row['deadline_at']) ?? Number.NaN,
    // Read as stored; core refuses a malformed list or verdict (the round is then blind in the history, or "invalid" as the current one).
    expected: Array.isArray(row['expected']) ? (row['expected'] as Round['expected']) : [],
    results,
    verdict: (row['verdict'] ?? null) as RoundVerdict | null,
  };
}
