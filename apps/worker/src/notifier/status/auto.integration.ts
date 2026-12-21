// The automatic status page update of a Critical incident (T-268) against the slot database: the rows the API's publishStatusUpdate
// writes, once per incident and page also when two fan-outs run at the same time, nothing for a page with the option off.
import { randomUUID } from 'node:crypto';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany } from '../../integration/support.ts';
import { publishAutoUpdates } from './auto.ts';
import { readStatusMessage } from './payload.ts';

let app: App;

beforeAll(() => {
  app = appDatabase();
});
afterAll(async () => {
  await app.close();
});

const q = async (c: Company, sql: string, values: unknown[] = []) => app.tenant(c.orgId, async ({ query }) => query(sql, values));

async function setup(options: readonly Record<string, unknown>[]): Promise<{ c: Company; pages: string[]; incidentId: string }> {
  const c = await createCompany(app, 1);
  const pages = options.map(() => uuidv7()).sort();
  for (const [i, pageId] of pages.entries()) {
    await q(c, 'INSERT INTO status_pages (org_id, id, name, slug, options) VALUES ($1, $2, $3, $4, $5::jsonb)', [c.orgId, pageId, `P${String(i)}`, `auto-${randomUUID().slice(0, 8)}`, JSON.stringify(options[i])]);
    await q(c, "INSERT INTO status_components (org_id, id, page_id, name, position, service_ids) VALUES ($1, $2, $3, 'API', 0, $4::uuid[])", [c.orgId, uuidv7(), pageId, [c.serviceId]]);
  }
  const incidentId = uuidv7();
  await q(
    c,
    `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at, opened_round_at,
       escalation_level, escalation_policy_snapshot)
     VALUES ($1, $2, 1, 'check', $3, $4, $5, 'critical', 'triggered', 'gateway', now(), now(), 0, $6::jsonb)`,
    [c.orgId, incidentId, c.envId, c.checkIds[0], c.serviceId, JSON.stringify({ policyId: 'p', version: 1, repeatTimes: 0, repeatPauseMin: 15, levels: [{ delayMin: 0, targets: [] }] })],
  );
  return { c, pages, incidentId };
}

/** The incident.event realtime events of an incident in the outbox (T-378). */
async function realtimeOf(c: Company, incidentId: string): Promise<unknown[]> {
  const rows = await q(c, "SELECT payload FROM outbox WHERE kind = 'realtime' AND payload #>> '{event,data,incident_id}' = $1 ORDER BY id", [incidentId]);
  return rows.map((r) => {
    const payload: unknown = r['payload'];
    return typeof payload === 'object' && payload !== null && 'event' in payload ? payload.event : null;
  });
}

const opening = (incidentId: string) => ({ incidentId, severity: 'critical' as const, reason: 'opened', audience: 'step0' });

describe('automatic status page update', () => {
  it('writes the update, its mail row and the incident event; a page with the option off gets nothing; a second run writes nothing', async () => {
    const { c, pages, incidentId } = await setup([{ critical_template: true, critical_message: 'Сбой оплаты, разбираемся.' }, {}]);
    const outcome = await app.tenant(c.orgId, ({ query }) => publishAutoUpdates(query, c.orgId, opening(incidentId), uuidv7));
    const on = pages[0];
    expect(outcome).toEqual({ kind: 'done', written: [on], problems: [] });
    const updates = await q(c, 'SELECT id, page_id, state, message FROM status_updates WHERE incident_id = $1', [incidentId]);
    expect(updates.map((u) => [u['page_id'], u['state'], u['message']])).toEqual([[on, 'investigating', 'Сбой оплаты, разбираемся.']]);
    const mail = await q(c, "SELECT payload FROM outbox WHERE kind = 'status_email' AND payload->>'updateId' = $1", [updates[0]?.['id']]);
    expect(readStatusMessage(mail[0]?.['payload'])).toEqual({ kind: 'status_update', payload: { v: 1, source: 'status_update', pageId: on, updateId: updates[0]?.['id'] } });
    const events = await q(c, "SELECT id, at, actor_id, data FROM incident_events WHERE incident_id = $1 AND type = 'status_page'", [incidentId]);
    expect(events).toHaveLength(1);
    expect(events[0]?.['actor_id']).toBeNull();
    expect(events[0]?.['data']).toMatchObject({ auto: true, page_ids: [on], state: 'investigating' });
    // T-378: the entry's incident.event for the panel, with the env of the incident and the instant of the entry
    const at = events[0]?.['at'];
    expect(at).toBeInstanceOf(Date);
    expect(await realtimeOf(c, incidentId)).toEqual([
      {
        type: 'incident.event',
        org_id: c.orgId,
        env_id: c.envId,
        at: at instanceof Date ? at.toISOString() : null,
        data: { incident_id: incidentId, event_id: events[0]?.['id'], event_type: 'status_page' },
      },
    ]);
    const again = await app.tenant(c.orgId, ({ query }) => publishAutoUpdates(query, c.orgId, opening(incidentId), uuidv7));
    expect(again).toEqual({ kind: 'done', written: [], problems: ['status.auto_already_updated'] });
    expect(await q(c, 'SELECT 1 FROM status_updates WHERE incident_id = $1', [incidentId])).toHaveLength(1);
    expect(await realtimeOf(c, incidentId)).toHaveLength(1);
  });

  it('two fan-outs at the same time write one update per page (the page lock serialises them)', async () => {
    const { c, pages, incidentId } = await setup([{ critical_template: true, critical_message: 'a' }, { critical_template: true, critical_message: 'b' }]);
    const run = () => app.tenant(c.orgId, ({ query }) => publishAutoUpdates(query, c.orgId, opening(incidentId), uuidv7));
    const both = await Promise.all([run(), run()]);
    const written = both.flatMap((o) => (o.kind === 'done' ? o.written : []));
    expect(written.sort()).toEqual(pages);
    const rows = await q(c, 'SELECT page_id FROM status_updates WHERE incident_id = $1 ORDER BY page_id', [incidentId]);
    expect(rows.map((r) => r['page_id'])).toEqual(pages);
    expect(await q(c, "SELECT 1 FROM incident_events WHERE incident_id = $1 AND type = 'status_page'", [incidentId])).toHaveLength(1);
    expect(await realtimeOf(c, incidentId)).toHaveLength(1);
  });
});
