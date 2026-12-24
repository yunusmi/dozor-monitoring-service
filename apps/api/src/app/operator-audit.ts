// operator_audit_log of every call of the operator API (T-198; T-197, Q-98): reads too. The entry is written in the transaction of the
// request, as the acting operator (the database refuses another operator_id), and commits or rolls back with what the request did. The
// diff is built like the one of audit_log (audit.ts `buildDiff`): plain snapshots, secret-looking keys dropped, bounded.
import { isUuid } from '@dozor/database/client';
import { buildDiff } from './audit.ts';
import { FoundationError } from './errors.ts';
import type { OperatorApiScope } from './operator.ts';

export interface OperatorAuditEntry {
  /** Default: the endpoint id (`admin.flags.set`). */
  readonly action?: string;
  readonly objectType: string;
  readonly objectId?: string | null;
  /** The company the action concerns, when there is one. */
  readonly orgId?: string | null;
  /** Plain snapshots; a read records what it was asked (`after`: the query), a change what it changed. */
  readonly before?: Readonly<Record<string, unknown>> | null;
  readonly after?: Readonly<Record<string, unknown>> | null;
}

const MAX_LABEL = 100;
const MAX_OBJECT_ID = 200;

function label(text: string, what: string, max: number): string {
  if (text.trim() === '' || text.length > max) throw new FoundationError(`operator audit: ${what} must be 1..${max} characters`);
  return text;
}

/** The audit of one operator request. The pipeline refuses the answer of a route that recorded nothing (500 and rollback). */
export class OperatorAuditRecorder {
  readonly #endpointId: string;
  readonly #scope: OperatorApiScope;
  #count = 0;

  constructor(endpointId: string, scope: OperatorApiScope) {
    this.#endpointId = endpointId;
    this.#scope = scope;
  }

  get count(): number {
    return this.#count;
  }

  async record(entry: OperatorAuditEntry): Promise<void> {
    const action = label(entry.action ?? this.#endpointId, 'action', MAX_LABEL);
    const objectType = label(entry.objectType, 'objectType', MAX_LABEL);
    const objectId = entry.objectId ?? null;
    if (objectId !== null) label(objectId, 'objectId', MAX_OBJECT_ID);
    const orgId = entry.orgId ?? null;
    if (orgId !== null && !isUuid(orgId)) throw new FoundationError('operator audit: orgId must be a uuid');
    const { models, transaction, operatorId } = this.#scope;
    await models.OperatorAuditLog.create(
      { operatorId, action, objectType, objectId, orgId: orgId?.toLowerCase() ?? null, diff: buildDiff(entry.before, entry.after) },
      { transaction },
    );
    this.#count += 1;
  }
}
