// The automatic status page update of a Critical incident (T-268) against a fake database: what triggers it, which pages, once per
// incident and page, the rows written (the API's shape) and every skip. The real database: auto.integration.ts.
import { describe, expect, it } from 'vitest';
import { type Answer, fakeQuery } from '../core/fakes.test-support.ts';
import { type OpeningMessage, publishAutoUpdates, templateOf, triggers } from './auto.ts';
import { AUTO_UPDATE_PARAMS, type AutoUpdateParams } from './params.ts';
import { readStatusMessage } from './payload.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const INCIDENT = '01890000-0000-7000-8000-000000000002';
const SERVICE = '01890000-0000-7000-8000-000000000003';
const PAGE_A = '01890000-0000-7000-8000-0000000000a1';
const PAGE_B = '01890000-0000-7000-8000-0000000000a2';

const opening: OpeningMessage = { incidentId: INCIDENT, severity: 'critical', reason: 'opened', audience: 'step0' };
const on = (message: string) => ({ critical_template: true, critical_message: message });

interface World {
  incident?: Record<string, unknown> | null;
  pages?: Record<string, unknown>[];
  /** pages that already have an update of the incident */
  updated?: string[];
}

function world(w: World = {}) {
  const incident = w.incident === undefined ? { status: 'triggered', root_service_id: SERVICE, env_name: 'Production', env_key: 'production', archived_at: null } : w.incident;
  const answer: Answer = (sql, values) => {
    if (sql.includes('FROM incidents i')) return incident === null ? [] : [incident];
    if (sql.includes('FROM status_pages p')) return w.pages ?? [];
    if (sql.includes('FROM status_updates')) return (w.updated ?? []).includes(String(values[1])) ? [{ found: 1 }] : [];
    return undefined;
  };
  let n = 0;
  const newId = () => `01890000-0000-7000-8000-${String((n += 1)).padStart(12, '0')}`;
  return { ...fakeQuery(() => 0, answer), newId };
}

const inserts = (statements: readonly { sql: string; values: readonly unknown[] }[], table: string) => statements.filter((s) => s.sql.startsWith(`INSERT INTO ${table}`));
/** The timeline entries: each is written with its incident.event in one statement (T-378). */
const timeline = (statements: readonly { sql: string; values: readonly unknown[] }[]) => statements.filter((s) => s.sql.includes('INSERT INTO incident_events'));

describe('triggers', () => {
  it('only the opening (step0, reason opened) of a Critical incident; the parameters are the interim', () => {
    expect(AUTO_UPDATE_PARAMS).toEqual({ reasons: ['opened'], state: 'investigating', environments: 'production', maxPages: 50 });
    expect(triggers(opening, AUTO_UPDATE_PARAMS)).toBe(true);
    expect(triggers({ ...opening, severity: 'warning' }, AUTO_UPDATE_PARAMS)).toBe(false);
    for (const reason of ['maintenance_ended', 'first_notice', 'severity_raised', 'repeat']) expect(triggers({ ...opening, reason }, AUTO_UPDATE_PARAMS)).toBe(false);
    for (const audience of ['repeat', 'escalation', 'incident', 'recovery', 'admins']) expect(triggers({ ...opening, audience }, AUTO_UPDATE_PARAMS)).toBe(false);
  });
});

describe('templateOf', () => {
  it('on with a text: the text as it is; off, missing, blank or broken: a problem code', () => {
    expect(templateOf(on('Мы расследуем сбой.'))).toEqual({ message: 'Мы расследуем сбой.' });
    expect(templateOf({ critical_message: 'x' })).toEqual({ problem: 'status.auto_off' });
    expect(templateOf({ critical_template: false, critical_message: 'x' })).toEqual({ problem: 'status.auto_off' });
    expect(templateOf({ critical_template: true })).toEqual({ problem: 'status.auto_template_blank' });
    expect(templateOf(on('   '))).toEqual({ problem: 'status.auto_template_blank' });
    expect(templateOf({ critical_template: 'true', critical_message: 'x' })).toEqual({ problem: 'status.auto_template_invalid' });
    expect(templateOf(on('x'.repeat(4001)))).toEqual({ problem: 'status.auto_template_invalid' });
    expect(templateOf(null)).toEqual({ problem: 'status.auto_template_invalid' });
  });
});

describe('publishAutoUpdates', () => {
  it('one update per page with the option on, its mail row (the worker reads it) and ONE incident event; pages locked in id order', async () => {
    const w = world({ pages: [{ id: PAGE_A, options: on('Сбой оплаты, разбираемся.') }, { id: PAGE_B, options: on('Second page text') }] });
    const outcome = await publishAutoUpdates(w.query, ORG, opening, w.newId);
    expect(outcome).toEqual({ kind: 'done', written: [PAGE_A, PAGE_B], problems: [] });
    const pageRead = w.statements.find((s) => s.sql.includes('FROM status_pages p'));
    expect(pageRead?.sql).toMatch(/p\.options -> 'critical_template' = 'true'::jsonb/);
    expect(pageRead?.sql).toMatch(/ORDER BY p\.id LIMIT \$3 FOR NO KEY UPDATE OF p/);
    expect(pageRead?.values).toEqual([ORG, SERVICE, 51]);
    // the company is share-locked first
    expect(w.statements[0]?.sql).toMatch(/FROM orgs WHERE id = \$1 FOR KEY SHARE/);
    const updates = inserts(w.statements, 'status_updates');
    expect(updates.map((s) => s.values.slice(2))).toEqual([
      [PAGE_A, INCIDENT, 'investigating', 'Сбой оплаты, разбираемся.'],
      [PAGE_B, INCIDENT, 'investigating', 'Second page text'],
    ]);
    const mails = inserts(w.statements, 'outbox');
    expect(mails.map((s) => s.values[1])).toEqual(['status_email', 'status_email']);
    expect(readStatusMessage(JSON.parse(String(mails[0]?.values[2])))).toEqual({ kind: 'status_update', payload: { v: 1, source: 'status_update', pageId: PAGE_A, updateId: updates[0]?.values[1] } });
    const events = timeline(w.statements);
    expect(events).toHaveLength(1);
    expect(events[0]?.sql).toMatch(/'status_page', NULL/);
    expect(JSON.parse(String(events[0]?.values[3]))).toEqual({
      state: 'investigating',
      message: 'Сбой оплаты, разбираемся.',
      page_ids: [PAGE_A, PAGE_B],
      update_ids: [updates[0]?.values[1], updates[1]?.values[1]],
      auto: true,
    });
    // T-378: its incident.event for the panel in the same statement (env and instant put in by the database)
    expect(events[0]?.sql).toMatch(/^WITH ev AS \(INSERT INTO incident_events .* RETURNING incident_id, at\),\s+rt AS \(INSERT INTO outbox/s);
    expect(JSON.parse(String(events[0]?.values[4]))).toEqual({
      v: 1,
      event: {
        type: 'incident.event',
        org_id: ORG,
        env_id: '00000000-0000-4000-8000-000000000000',
        at: '2000-01-01T00:00:00.000Z',
        data: { incident_id: INCIDENT, event_id: events[0]?.values[1], event_type: 'status_page' },
      },
    });
  });

  it('once per incident and page: a page that already has an update of the incident (a second run, or a person first) gets none', async () => {
    const w = world({ pages: [{ id: PAGE_A, options: on('a') }, { id: PAGE_B, options: on('b') }], updated: [PAGE_A] });
    const outcome = await publishAutoUpdates(w.query, ORG, opening, w.newId);
    expect(outcome).toEqual({ kind: 'done', written: [PAGE_B], problems: ['status.auto_already_updated'] });
    expect(inserts(w.statements, 'status_updates').map((s) => s.values[2])).toEqual([PAGE_B]);
    const again = world({ pages: [{ id: PAGE_A, options: on('a') }], updated: [PAGE_A] });
    expect(await publishAutoUpdates(again.query, ORG, opening, again.newId)).toEqual({ kind: 'done', written: [], problems: ['status.auto_already_updated'] });
    expect(timeline(again.statements)).toHaveLength(0);
    expect(inserts(again.statements, 'outbox')).toHaveLength(0);
  });

  it('a blank or broken template writes nothing for that page and is reported; more pages than the bound are cut', async () => {
    const w = world({ pages: [{ id: PAGE_A, options: { critical_template: true } }, { id: PAGE_B, options: { critical_template: true, critical_message: 7 } }] });
    expect(await publishAutoUpdates(w.query, ORG, opening, w.newId)).toEqual({ kind: 'done', written: [], problems: ['status.auto_template_blank', 'status.auto_template_invalid'] });
    expect(inserts(w.statements, 'status_updates')).toHaveLength(0);
    const params: AutoUpdateParams = { ...AUTO_UPDATE_PARAMS, maxPages: 1 };
    const cut = world({ pages: [{ id: PAGE_A, options: on('a') }, { id: PAGE_B, options: on('b') }] });
    expect(await publishAutoUpdates(cut.query, ORG, opening, cut.newId, params)).toEqual({ kind: 'done', written: [PAGE_A], problems: ['status.auto_pages_cut'] });
  });

  it('skips, writing nothing: not an opening, gone, resolved, no service, archived or non-production environment', async () => {
    const cases: [World, OpeningMessage, string | null][] = [
      [{}, { ...opening, severity: 'warning' }, null],
      [{ incident: null }, opening, 'status.auto_incident_gone'],
      [{ incident: { status: 'resolved', root_service_id: SERVICE, env_name: 'Production', env_key: 'production', archived_at: null } }, opening, 'status.auto_incident_resolved'],
      [{ incident: { status: 'triggered', root_service_id: null, env_name: 'Production', env_key: 'production', archived_at: null } }, opening, 'status.auto_no_service'],
      [{ incident: { status: 'triggered', root_service_id: SERVICE, env_name: 'Production', env_key: 'production', archived_at: new Date() } }, opening, 'status.auto_env_archived'],
      [{ incident: { status: 'triggered', root_service_id: SERVICE, env_name: 'Staging', env_key: 'staging', archived_at: null } }, opening, 'status.auto_not_production'],
    ];
    for (const [state, message, reason] of cases) {
      const w = world({ ...state, pages: [{ id: PAGE_A, options: on('a') }] });
      const outcome = await publishAutoUpdates(w.query, ORG, message, w.newId);
      expect(outcome).toEqual(reason === null ? { kind: 'not_applicable' } : { kind: 'skipped', reason });
      expect(w.statements.filter((s) => s.sql.startsWith('INSERT'))).toHaveLength(0);
    }
    // environments `any`: a staging incident is published
    const any = world({ incident: { status: 'triggered', root_service_id: SERVICE, env_name: 'Staging', env_key: 'staging', archived_at: null }, pages: [{ id: PAGE_A, options: on('a') }] });
    expect(await publishAutoUpdates(any.query, ORG, opening, any.newId, { ...AUTO_UPDATE_PARAMS, environments: 'any' })).toEqual({ kind: 'done', written: [PAGE_A], problems: [] });
  });
});
