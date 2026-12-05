// The timer sweep against recording fakes: paging past what a pass leaves, the per-pass bound, conflicts retried, failures and broken
// incidents left alone for a pause, never a stop of the pass. The SQL itself runs in escalation.integration.ts.
import type { AppDatabase, Row, Scope, SystemDatabase } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { EngineConflict } from '../incidents/conflict.ts';
import type { Logger } from '../logger.ts';
import type { FireOutcome } from './escalator.ts';
import { EscalationTimer } from './timer.ts';

const ORG = '00000000-0000-7000-8000-000000000001';
const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

interface Page {
  readonly sql: string;
  readonly values: readonly unknown[];
}

function fakes(due: readonly string[], fire: (incidentId: string, attempt: number) => Promise<FireOutcome>) {
  const pages: Page[] = [];
  const fired: string[] = [];
  const errors: string[] = [];
  const warns: { event: string; fields: unknown }[] = [];
  const attempts = new Map<string, number>();
  const scope = (query: Scope<unknown>['query']): Scope<unknown> => ({ query }) as unknown as Scope<unknown>;
  const rows: Row[] = due.map((incident, i) => ({ org_id: ORG, id: incident, cursor_at: `2026-12-05 10:00:0${i}+00` }));
  const system = {
    system: (fn: (scope: Scope<unknown>) => Promise<unknown>) =>
      fn(
        scope((sql, values = []) => {
          pages.push({ sql, values });
          // As the SQL: held keys ($3) are left out, the page starts after the cursor ($4, $5), at most $2 rows.
          const limit = Number(values[1]);
          const held = new Set(values[2] as string[]);
          const start = values[4] === undefined ? 0 : rows.findIndex((r) => r['id'] === values[4]) + 1;
          return Promise.resolve(rows.slice(start).filter((r) => !held.has(`${ORG}/${String(r['id'])}`)).slice(0, limit));
        }),
      ),
  } as unknown as SystemDatabase<unknown>;
  const app = {
    tenant: (_org: string, _options: unknown, fn: (scope: Scope<unknown>) => Promise<unknown>) => fn(scope(() => Promise.resolve([]))),
  } as unknown as AppDatabase<unknown>;
  const escalator = {
    fire: (_scope: { readonly orgId: string }, incidentId: string): Promise<FireOutcome> => {
      const attempt = (attempts.get(incidentId) ?? 0) + 1;
      attempts.set(incidentId, attempt);
      fired.push(incidentId);
      return fire(incidentId, attempt);
    },
  };
  const logger: Logger = {
    info: () => undefined,
    warn: (event, fields) => warns.push({ event, fields }),
    error: (event, _error, fields) => errors.push(`${event}:${String(fields?.['incidentId'])}`),
  };
  return { pages, fired, errors, warns, system, app, escalator, logger };
}

const sent: FireOutcome = { kind: 'sent', index: 1, sends: 'step', messages: 1 };

describe('EscalationTimer', () => {
  it('pages through every due timer in order with the text cursor, and counts what it did', async () => {
    const due = [1, 2, 3, 4, 5].map(id);
    const f = fakes(due, () => Promise.resolve(sent));
    const timer = new EscalationTimer({ ...f, now: () => 1_000, pageSize: 2 });
    expect(await timer.tick()).toEqual({ fired: 5, sent: 5, skipped: 0, failed: 0 });
    expect(f.fired).toEqual(due);
    expect(f.pages.map((p) => p.values.slice(2))).toEqual([[[]], [[], `2026-12-05 10:00:01+00`, id(2)], [[], `2026-12-05 10:00:03+00`, id(4)]]);
    expect(f.pages[0]?.sql).toMatch(/escalate_at <= \$1 AND status <> 'resolved'/);
    expect(f.pages[0]?.sql).toMatch(/\(org_id::text \|\| '\/' \|\| id::text\) <> ALL \(\$3::text\[\]\)/);
    expect(f.pages[1]?.sql).toMatch(/\(escalate_at, id\) > \(\$4::timestamptz, \$5::uuid\) ORDER BY escalate_at, id/);
    expect(f.pages[0]?.values[0]).toEqual(new Date(1_000));
  });

  it('decides at most maxPerTick incidents in one pass', async () => {
    const f = fakes([1, 2, 3, 4, 5].map(id), () => Promise.resolve(sent));
    const timer = new EscalationTimer({ ...f, pageSize: 2, maxPerTick: 3 });
    expect(await timer.tick()).toMatchObject({ fired: 3 });
    expect(f.fired).toEqual([1, 2, 3].map(id));
  });

  it('a conflict runs the whole transaction again; one failure is logged and the pass goes on', async () => {
    const f = fakes([1, 2, 3].map(id), (incident, attempt) => {
      if (incident === id(1) && attempt === 1) return Promise.reject(new EngineConflict('incident'));
      if (incident === id(2)) return Promise.reject(new Error('connection lost'));
      return Promise.resolve(sent);
    });
    const timer = new EscalationTimer({ ...f });
    expect(await timer.tick()).toEqual({ fired: 2, sent: 2, skipped: 0, failed: 1 });
    expect(f.fired).toEqual([id(1), id(1), id(2), id(3)]);
    expect(f.errors).toEqual([`escalation.gave_up:${id(2)}`]);
  });

  it('a broken or failed incident is left alone for retryAfterMs, then decided again; a not-due one is never held', async () => {
    const outcomes: Record<string, FireOutcome> = {
      [id(1)]: { kind: 'invalid', field: 'policy.invalid_policy.levels' },
      [id(2)]: { kind: 'unchanged', reason: 'not_due' },
      [id(3)]: { kind: 'unchanged', reason: 'acknowledged' },
      [id(4)]: { kind: 'skipped' },
    };
    const f = fakes([1, 2, 3, 4, 5].map(id), (incident) =>
      incident === id(5) ? Promise.reject(new Error('boom')) : Promise.resolve(outcomes[incident] ?? sent),
    );
    let now = 10_000;
    const timer = new EscalationTimer({ ...f, now: () => now, retryAfterMs: 60_000 });
    expect(await timer.tick()).toEqual({ fired: 4, sent: 0, skipped: 1, failed: 1 });
    f.fired.length = 0;
    now += 59_999;
    expect(await timer.tick()).toEqual({ fired: 2, sent: 0, skipped: 1, failed: 0 });
    expect(f.fired).toEqual([id(2), id(4)]);
    // The held ones are left out by the query itself.
    expect(f.pages[f.pages.length - 1]?.values[2]).toEqual([1, 3, 5].map((n) => `${ORG}/${id(n)}`));
    f.fired.length = 0;
    now += 1;
    await timer.tick();
    expect(f.fired).toEqual([1, 2, 3, 4, 5].map(id));
  });

  it('more held incidents than maxPerTick never keep a healthy timer behind them from firing', async () => {
    const broken = [1, 2, 3, 4, 5].map(id);
    const healthy = id(6);
    const f = fakes([...broken, healthy], (incident) =>
      Promise.resolve<FireOutcome>(incident === healthy ? { kind: 'unchanged', reason: 'not_due' } : { kind: 'invalid', field: 'x' }),
    );
    const timer = new EscalationTimer({ ...f, now: () => 10_000, pageSize: 2, maxPerTick: 3 });
    await timer.tick();
    // The idle decisions do not spend the budget of three: the healthy one behind five broken ones is reached in the first pass.
    expect(f.fired).toEqual([...broken, healthy]);
    // Five held incidents sort first, the bound is three: the healthy one still fires on every pass.
    f.fired.length = 0;
    expect(await timer.tick()).toMatchObject({ fired: 1 });
    expect(f.fired).toEqual([healthy]);
    expect(await timer.tick()).toMatchObject({ fired: 1 });
    expect(f.fired).toEqual([healthy, healthy]);
  });

  it('more broken incidents than maxHeld: the forgotten ones are decided again, warned once per pass, and never spend the budget of the pass', async () => {
    const broken = [1, 2, 3, 4].map(id);
    const healthy = id(5);
    const f = fakes([...broken, healthy], (incident) =>
      Promise.resolve<FireOutcome>(incident === healthy ? sent : { kind: 'invalid', field: 'x' }),
    );
    const timer = new EscalationTimer({ ...f, now: () => 10_000, pageSize: 10, maxPerTick: 1, maxHeld: 2 });
    // maxPerTick is one: four idle decisions come first and the healthy timer is still decided in the same pass.
    expect(await timer.tick()).toMatchObject({ fired: 5, sent: 1 });
    expect(f.warns).toEqual([{ event: 'escalation.held_overflow', fields: { held: 2, maxHeld: 2, forgotten: 2 } }]);
    // The two forgotten ones (1 and 2) are decided again, the two held ones are left out by the query; one warning per pass again.
    f.fired.length = 0;
    expect(await timer.tick()).toMatchObject({ fired: 3, sent: 1 });
    expect(f.fired).toEqual([id(1), id(2), healthy]);
    expect(f.warns).toHaveLength(2);
  });

  it('no warning while the held incidents fit', async () => {
    const f = fakes([1, 2].map(id), () => Promise.resolve<FireOutcome>({ kind: 'invalid', field: 'x' }));
    await new EscalationTimer({ ...f, maxHeld: 2 }).tick();
    expect(f.warns).toEqual([]);
  });

  it('reads at most maxPages pages in one pass', async () => {
    const f = fakes([1, 2, 3, 4, 5, 6, 7].map(id), () => Promise.resolve(sent));
    const timer = new EscalationTimer({ ...f, pageSize: 2, maxPages: 2 });
    expect(await timer.tick()).toMatchObject({ fired: 4 });
    expect(f.pages).toHaveLength(2);
  });

  it('a second start(), or a start while the last pass after stop() still runs, never makes a second loop', async () => {
    let inFlight = 0;
    let most = 0;
    const f = fakes([id(1)], async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return sent;
    });
    const timer = new EscalationTimer({ ...f, tickMs: 1 });
    timer.start();
    timer.start();
    for (let i = 0; i < 200 && f.fired.length < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
    // Stop while a pass runs and start again at once: the running pass schedules the one next loop.
    while (inFlight === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    const stopping = timer.stop();
    timer.start();
    await stopping;
    const before = f.fired.length;
    for (let i = 0; i < 200 && f.fired.length < before + 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
    await timer.stop();
    expect(f.fired.length).toBeGreaterThanOrEqual(before + 4);
    expect(most).toBe(1);
  });

  it('stop() ends the pass after the incident in progress and stops the schedule', async () => {
    const holder: { timer: EscalationTimer | null; stopping: Promise<void>[] } = { timer: null, stopping: [] };
    const f = fakes([1, 2, 3].map(id), () => {
      if (holder.timer !== null && holder.stopping.length === 0) holder.stopping.push(holder.timer.stop());
      return Promise.resolve(sent);
    });
    const timer = new EscalationTimer({ ...f, tickMs: 1 });
    holder.timer = timer;
    expect(await timer.tick()).toMatchObject({ fired: 1 });
    await Promise.all(holder.stopping);
    expect(holder.stopping).toHaveLength(1);
    expect(f.fired).toEqual([id(1)]);
  });

  it('runs passes on its own after start() until stop()', async () => {
    const f = fakes([id(1)], () => Promise.resolve(sent));
    const timer = new EscalationTimer({ ...f, tickMs: 1 });
    timer.start();
    for (let i = 0; i < 200 && f.fired.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    await timer.stop();
    const count = f.fired.length;
    expect(count).toBeGreaterThanOrEqual(2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.fired.length).toBe(count);
  });
});
