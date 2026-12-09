// The fan-out of a published status update (T-271): in one transaction of the company the update and its page are read, the page row
// is locked (NO KEY UPDATE: two fan-outs of the same page never pass the duplicate check together) and one `status_email` row per
// subscriber whose choice of components the update touches is written (children.ts). The parent is marked sent by the consumer.
// A fan-out that runs again (its result was lost) writes only the children that are missing.
import type { Logger } from '../../logger.ts';
import type { DeliveryOutcome, StatusHandler, TakenStatusRow } from '../core/consumer.ts';
import { SCOPE_TIMEOUT_MS } from '../core/params.ts';
import type { Query, TenantRunner } from '../core/rows.ts';
import { writeStatusChildren } from './children.ts';
import { STATUS_MAIL_PARAMS, type StatusMailParams } from './params.ts';
import type { StatusUpdateNotify } from './payload.ts';

export interface StatusFanoutOptions {
  readonly app: TenantRunner;
  readonly logger: Logger;
  readonly params?: StatusMailParams;
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * The components of the page an update touches: those that show the root service of its incident. null: the whole page (see
 * StatusMailParams.untouchedUpdate when nothing is touched).
 */
export async function touchedComponents(query: Query, orgId: string, pageId: string, incidentId: string | null, params: StatusMailParams): Promise<string[] | null> {
  const untouched = params.untouchedUpdate === 'whole_page' ? null : [];
  if (incidentId === null) return untouched;
  const [incident] = await query('SELECT root_service_id FROM incidents WHERE org_id = $1 AND id = $2', [orgId, incidentId]);
  const service = text(incident?.['root_service_id']);
  if (service === null) return untouched;
  const rows = await query('SELECT id FROM status_components WHERE org_id = $1 AND page_id = $2 AND $3::uuid = ANY (service_ids) ORDER BY id', [orgId, pageId, service]);
  const ids = rows.map((row) => text(row['id'])).filter((id): id is string => id !== null);
  return ids.length === 0 ? untouched : ids;
}

export class StatusFanout implements StatusHandler {
  readonly #o: StatusFanoutOptions;

  constructor(options: StatusFanoutOptions) {
    this.#o = options;
  }

  async handle(row: TakenStatusRow): Promise<DeliveryOutcome> {
    const { message } = row;
    if (message.kind !== 'status_update') return { kind: 'failed', reason: 'not_a_fanout' };
    const payload = message.payload;
    return this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, async ({ query }) => {
      const result = await this.#fanout(query, row, payload);
      const where = { orgId: row.orgId, outboxId: row.id, kind: message.kind };
      if (result.kind === 'cancelled') return result;
      this.#o.logger.info('status.fanout', { ...where, written: result.written });
      return { kind: 'sent' };
    });
  }

  async #fanout(query: Query, row: TakenStatusRow, payload: StatusUpdateNotify): Promise<{ kind: 'cancelled'; reason: string } | { kind: 'done'; written: number }> {
    const { orgId } = row;
    // The company first (KEY SHARE, the order of every writer of the API), then the page: the order of the editor (store.ts).
    await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId]);
    const [page] = await query('SELECT id FROM status_pages WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, payload.pageId]);
    if (page === undefined) return { kind: 'cancelled', reason: 'page_gone' };
    const [update] = await query('SELECT incident_id FROM status_updates WHERE org_id = $1 AND id = $2 AND page_id = $3', [orgId, payload.updateId, payload.pageId]);
    if (update === undefined) return { kind: 'cancelled', reason: 'update_gone' };
    const components = await touchedComponents(query, orgId, payload.pageId, text(update['incident_id']), this.#o.params ?? STATUS_MAIL_PARAMS);
    const written = await writeStatusChildren(query, {
      orgId,
      parent: row.id,
      pageId: payload.pageId,
      components,
      subject: { type: 'update', updateId: payload.updateId },
    });
    return { kind: 'done', written };
  }
}
