// Publishing an update on a status page (T-271): the `status_updates` row and the `status_email` outbox row that mails it to the
// confirmed subscribers of the page, in the SAME transaction (backend rules: notifications go through the outbox with the change).
// The worker fans the row out to one mail per subscriber (apps/worker/src/notifier/status). The caller audits and evicts the snapshot.
// The writer is POST /incidents/{id}/status-page (contract incidentsStatusPage, T-268, incidents/status-page.ts): it publishes through
// this function, so that no update goes out without its mail. The automatic update of a Critical incident (T-268) is written by the
// worker (apps/worker/src/notifier/status/auto.ts) with the same two rows.
import type { StatusUpdateState } from '@dozor/contracts/common';
import { uuidv7 } from '@dozor/database/client';
import { FoundationError } from '../../app/index.ts';
import { date } from '../public/rows.ts';
import { shareCompany, type Tenant } from './store.ts';

/** The outbox kind of every status page mail (OUTBOX_KINDS of @dozor/database). */
export const STATUS_EMAIL_KIND = 'status_email';

export interface StatusUpdateNotify {
  readonly v: 1;
  readonly source: 'status_update';
  readonly pageId: string;
  readonly updateId: string;
}

/** The payload the worker reads (StatusUpdateNotifySchema of notifier/status/payload.ts; a database test pins both). Ids only. */
export function statusUpdatePayload(pageId: string, updateId: string): StatusUpdateNotify {
  return { v: 1, source: 'status_update', pageId, updateId };
}

export interface PublishedUpdate {
  readonly id: string;
  /** The time of the database (the column default). */
  readonly at: Date;
}

export interface UpdateWrite {
  readonly pageId: string;
  readonly incidentId: string | null;
  readonly state: StatusUpdateState;
  /** At most 4000 characters (the column and the contract IncidentStatusPageRequest). */
  readonly message: string;
}

/**
 * Writes the update and its mail in the transaction of `tenant`. The page must be a page of the company (its foreign key refuses
 * another); the company row is shared first (KEY SHARE), as before every insert that names it.
 */
export async function publishStatusUpdate(tenant: Tenant, update: UpdateWrite): Promise<PublishedUpdate> {
  const { orgId } = tenant;
  await shareCompany(tenant);
  const id = uuidv7();
  const [row] = await tenant.query('INSERT INTO status_updates (org_id, id, page_id, incident_id, state, message) VALUES ($1, $2, $3, $4, $5, $6) RETURNING at', [
    orgId,
    id,
    update.pageId,
    update.incidentId,
    update.state,
    update.message,
  ]);
  if (row === undefined) throw new FoundationError('an inserted status update returned no row');
  await tenant.query('INSERT INTO outbox (org_id, kind, payload) VALUES ($1, $2, $3::jsonb)', [orgId, STATUS_EMAIL_KIND, JSON.stringify(statusUpdatePayload(update.pageId, id))]);
  return { id, at: date(row, 'at') };
}
