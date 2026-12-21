// The automatic status page update of a Critical incident (T-268, BUSINESS_LOGIC 7: "Опция автоматического обновления по
// Critical-инциденту с шаблоном сообщения; дежурный может отредактировать").
//
// The notifier's fan-out of the opening message of an incident (kind notify, audience step0, reason `opened`) calls it after the people
// were paged, in a transaction of its own: a status page problem never holds back a page of a person. Every page of the company whose
// option `critical_template` is true (off when missing) and that shows the root service of the incident gets ONE update
// (state `investigating`, the text `critical_message` of the page as it is) with its `status_email` outbox row, the rows the API's
// publishStatusUpdate writes (apps/api/src/modules/status/updates.ts), plus one `status_page` event on the incident (actor null,
// `auto: true`). The on-call person edits it by publishing the next update (POST /incidents/{id}/status-page).
//
// Once per incident and page: each page row is locked (NO KEY UPDATE, the lock of the status mail fan-out and of the editor) and a
// page that already has an update of this incident (automatic, or published by a person first) gets none. A fan-out that runs again
// (its result was lost, two workers, a redelivered message) therefore writes nothing twice. Every open product rule is a parameter of
// AUTO_UPDATE_PARAMS (params.ts).
import { StatusPageServerOptions } from '@dozor/contracts/status-pages';
import { isProductionEnvironment } from '@dozor/core/config';
import { timelineWithEvent } from '../../incidents/realtime.ts';
import type { Query } from '../core/rows.ts';
import { AUTO_UPDATE_PARAMS, type AutoUpdateParams } from './params.ts';
import { STATUS_KIND, StatusUpdateNotifySchema } from './payload.ts';

/** What triggers it: the opening message of the fan-out (the incident notify payload). */
export interface OpeningMessage {
  readonly incidentId: string;
  readonly severity: 'warning' | 'critical';
  readonly reason: string;
  readonly audience: string;
}

export type AutoUpdateOutcome =
  /** The message is not an opening of a Critical incident (nothing read). */
  | { readonly kind: 'not_applicable' }
  /** The incident is not one a page shows (gone, resolved, no service, not production); `reason` is a code. */
  | { readonly kind: 'skipped'; readonly reason: string }
  | {
      readonly kind: 'done';
      /** Pages that got an update now. */
      readonly written: readonly string[];
      /**
       * Codes (never values) of pages left out (already updated, template blank or broken, more pages than the bound) and of a
       * timeline realtime event the contract refused (`status.auto_realtime_refused`, the entry is written without it).
       */
      readonly problems: readonly string[];
    };

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The message is the opening of a Critical incident the automatic update answers. */
export function triggers(message: OpeningMessage, params: AutoUpdateParams): boolean {
  return message.audience === 'step0' && message.severity === 'critical' && params.reasons.includes(message.reason);
}

/**
 * The message of a page's options, or the problem code: the server options of the contract (the API checked them at save time; they
 * are read again here, a page written another way is not trusted). Blank: the option is on and has no text.
 */
export function templateOf(options: unknown): { readonly message: string } | { readonly problem: string } {
  const parsed = StatusPageServerOptions.safeParse(options);
  if (!parsed.success) return { problem: 'status.auto_template_invalid' };
  if (parsed.data.critical_template !== true) return { problem: 'status.auto_off' };
  const message = parsed.data.critical_message;
  if (message === undefined || message.trim().length === 0) return { problem: 'status.auto_template_blank' };
  return { message };
}

/** Writes the automatic updates of one opening, in the transaction of `query` (a tenant scope of the company, dozor_app). */
export async function publishAutoUpdates(
  query: Query,
  orgId: string,
  message: OpeningMessage,
  newId: () => string,
  params: AutoUpdateParams = AUTO_UPDATE_PARAMS,
): Promise<AutoUpdateOutcome> {
  if (!triggers(message, params)) return { kind: 'not_applicable' };
  // The company first (KEY SHARE: the inserts name it), then the pages, then the rows: the order of the API and of the mail fan-out.
  await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId]);
  const [incident] = await query(
    `SELECT i.status, i.root_service_id, e.name AS env_name, e.key AS env_key, e.archived_at
       FROM incidents i JOIN environments e ON e.org_id = i.org_id AND e.id = i.env_id
      WHERE i.org_id = $1 AND i.id = $2`,
    [orgId, message.incidentId],
  );
  if (incident === undefined) return { kind: 'skipped', reason: 'status.auto_incident_gone' };
  // Over before the fan-out got to it (a flap): an outage the page would announce after it ended.
  if (incident['status'] === 'resolved') return { kind: 'skipped', reason: 'status.auto_incident_resolved' };
  const service = text(incident['root_service_id']);
  if (service === null) return { kind: 'skipped', reason: 'status.auto_no_service' };
  if (incident['archived_at'] !== null) return { kind: 'skipped', reason: 'status.auto_env_archived' };
  if (params.environments === 'production' && !isProductionEnvironment({ name: text(incident['env_name']) ?? '', key: text(incident['env_key']) ?? '' })) {
    return { kind: 'skipped', reason: 'status.auto_not_production' };
  }
  // Pages with the option on that show the service, locked in id order (two openings of one company lock them alike).
  const pages = await query(
    `SELECT p.id, p.options FROM status_pages p
      WHERE p.org_id = $1 AND p.options -> 'critical_template' = 'true'::jsonb
        AND EXISTS (SELECT 1 FROM status_components c WHERE c.org_id = p.org_id AND c.page_id = p.id AND $2::uuid = ANY (c.service_ids))
      ORDER BY p.id LIMIT $3 FOR NO KEY UPDATE OF p`,
    [orgId, service, params.maxPages + 1],
  );
  const problems = new Set<string>();
  if (pages.length > params.maxPages) problems.add('status.auto_pages_cut');
  const written: string[] = [];
  const updateIds: string[] = [];
  for (const page of pages.slice(0, params.maxPages)) {
    const pageId = text(page['id']);
    if (pageId === null) continue;
    const template = templateOf(page['options']);
    if ('problem' in template) {
      problems.add(template.problem);
      continue;
    }
    // Read under the page lock: a second fan-out waits for the first and then sees its update.
    const known = await query('SELECT 1 AS found FROM status_updates WHERE org_id = $1 AND page_id = $2 AND incident_id = $3 LIMIT 1', [orgId, pageId, message.incidentId]);
    if (known.length > 0) {
      problems.add('status.auto_already_updated');
      continue;
    }
    const updateId = newId();
    await query('INSERT INTO status_updates (org_id, id, page_id, incident_id, state, message) VALUES ($1, $2, $3, $4, $5, $6)', [
      orgId,
      updateId,
      pageId,
      message.incidentId,
      params.state,
      template.message,
    ]);
    const payload = StatusUpdateNotifySchema.parse({ v: 1, source: 'status_update', pageId, updateId });
    await query('INSERT INTO outbox (org_id, kind, payload) VALUES ($1, $2, $3::jsonb)', [orgId, STATUS_KIND, JSON.stringify(payload)]);
    written.push(pageId);
    updateIds.push(updateId);
  }
  if (written.length > 0) {
    // One event for the pages of this opening (the timeline shows "status page updated, automatic"); no person acted.
    const data = { state: params.state, message: firstMessage(pages, written), page_ids: written, update_ids: updateIds, auto: true };
    const eventId = newId();
    const insert = {
      sql: `INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $2, $3, 'status_page', NULL, $4::jsonb)`,
      values: [orgId, eventId, message.incidentId, JSON.stringify(data)],
    };
    // The entry and its incident.event for the panel in one statement (T-378); a refused event is a problem code, the entry stays.
    const entry = { insert, incidentId: message.incidentId, eventId, eventType: 'status_page' };
    const statement = timelineWithEvent(orgId, entry, () => problems.add('status.auto_realtime_refused'));
    await query(statement.sql, statement.values);
  }
  return { kind: 'done', written, problems: [...problems] };
}

/** The text of the first page written (pages may carry different templates; the event shows one, the pages keep their own). */
function firstMessage(pages: readonly Readonly<Record<string, unknown>>[], written: readonly string[]): string {
  const first = pages.find((page) => page['id'] === written[0]);
  const template = first === undefined ? null : templateOf(first['options']);
  return template !== null && 'message' in template ? template.message : '';
}
