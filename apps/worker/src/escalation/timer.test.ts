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
  const attempts = new Map<string, number>();
  const scope = (query: Scope<unknown>['query']): Scope<unknown> => ({ query }) as unknown as Scope<unknown>;
  const rows: Row[] = due.map((incident, i) => ({ org_id: ORG, id: incident, cursor_at: `2026-12-05 10:00:0${i}+00` }));
  const system = {
    system: (fn: (scope: Scope<unknown>) => Promise<unknown>) =>
      fn(
        scope((sql, values = []) => {
          pages.push({ sql, values });
          const limit = Number(values[1]);
          const after = values[3] === undefined ? -1 : rows.findIndex((r) => r['id'] === values[3]);
          return Promise.resolve(rows.slice(after + 1, after + 1 + limit));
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
    warn: () => undefined,
    error: (event, _error, fields) => errors.push(`${event}:${String(fields?.['incidentId'])}`),
  };
  return { pages, fired, errors, system, app, escalator, logger };
}

const sent: FireOutcome = { kind: 'sent', index: 1, sends: 'step', messages: 1 };

describe('EscalationTimer', () => {
  it('pages through every due timer in order with the text cursor, and counts what it did', async () => {
    const due = [1, 2, 3, 4, 5].map(id);
    const f = fakes(due, () => Promise.resolve(sent));
    const timer = new EscalationTimer({ ...f, now: () => 1_000, pageSize: 2 });
    expect(await timer.tick()).toEqual({ fired: 5, sent: 5, skipped: 0, failed: 0 });
    expect(f.fired).toEqual(due);
    expect(f.pages.map((p) => p.values.slice(2))).toEqual([[], [`2026-12-05 10:00:01+00`, id(2)], [`2026-12-05 10:00:03+00`, id(4)]]);
    expect(f.pages[0]?.sql).toMatch(/escalate_at <= \$1 AND status <> 'resolved'/);
    expect(f.pages[1]?.sql).toMatch(/\(escalate_at, id\) > \(\$3::timestamptz, \$4::uuid\) ORDER BY escalate_at, id/);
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
    expect(await timer.tick()).toEqual({ fired: 4, sent: 0, skipped: 0, failed: 1 });
    f.fired.length = 0;
    now += 59_999;
    expect(await timer.tick()).toEqual({ fired: 2, sent: 0, skipped: 3, failed: 0 });
    expect(f.fired).toEqual([id(2), id(4)]);
    f.fired.length = 0;
    now += 1;
    await timer.tick();
    expect(f.fired).toEqual([1, 2, 3, 4, 5].map(id));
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
