import { MAX_ROUTES } from '@dozor/contracts/routes';
import { describe, expect, it, vi } from 'vitest';
import type { RouteEntry } from '../alerting/source';
import { planCriticalRoute, routeCriticalTo, RoutesFull } from './routing';

const NEW = 'c0000000-0000-4000-8000-000000000100';
const OTHER = 'c0000000-0000-4000-8000-000000000001';

describe('planCriticalRoute (T-368: a channel added in onboarding gets critical incidents)', () => {
  it('appends critical x the channel and keeps every row it read, also of unknown events and channels', () => {
    const routes: RouteEntry[] = [{ event: 'warning', channelId: NEW }, { event: 'critical', channelId: OTHER }, { event: 'pager_storm', channelId: 'x' }];
    expect(planCriticalRoute(routes, NEW)).toEqual({ kind: 'add', routes: [...routes, { event: 'critical', channelId: NEW }] });
  });

  it('a channel that already gets critical incidents needs nothing; another event of it is not enough', () => {
    expect(planCriticalRoute([{ event: 'critical', channelId: NEW }], NEW)).toEqual({ kind: 'present' });
    expect(planCriticalRoute([{ event: 'escalation', channelId: NEW }, { event: 'critical', channelId: OTHER }], NEW).kind).toBe('add');
    expect(planCriticalRoute([], NEW)).toEqual({ kind: 'add', routes: [{ event: 'critical', channelId: NEW }] });
  });

  it('at the contract limit nothing is added; one below it the last place is taken', () => {
    const fill = (n: number): RouteEntry[] => Array.from({ length: n }, (_, i) => ({ event: 'warning', channelId: `c${String(i)}` }));
    expect(planCriticalRoute(fill(MAX_ROUTES), NEW)).toEqual({ kind: 'full' });
    expect(planCriticalRoute(fill(MAX_ROUTES + 1), NEW)).toEqual({ kind: 'full' });
    const last = planCriticalRoute(fill(MAX_ROUTES - 1), NEW);
    expect(last.kind === 'add' ? last.routes.length : -1).toBe(MAX_ROUTES);
    // a full matrix that already routes the channel is fine as it is
    expect(planCriticalRoute([...fill(MAX_ROUTES - 1), { event: 'critical', channelId: NEW }], NEW)).toEqual({ kind: 'present' });
  });
});

describe('routeCriticalTo', () => {
  it('reads the matrix and writes it back with the pair; answers what the server holds', async () => {
    const held: RouteEntry[] = [{ event: 'warning', channelId: OTHER }];
    const answer: RouteEntry[] = [...held, { event: 'critical', channelId: NEW }];
    const source = { getRoutes: vi.fn(() => Promise.resolve(held)), putRoutes: vi.fn(() => Promise.resolve(answer)) };
    await expect(routeCriticalTo(source, NEW)).resolves.toBe(answer);
    expect(source.putRoutes).toHaveBeenCalledWith(answer);
  });

  it('writes nothing when the pair is there, and refuses a full matrix without writing', async () => {
    const present = { getRoutes: vi.fn(() => Promise.resolve([{ event: 'critical', channelId: NEW }])), putRoutes: vi.fn(() => Promise.resolve([])) };
    await expect(routeCriticalTo(present, NEW)).resolves.toEqual([{ event: 'critical', channelId: NEW }]);
    expect(present.putRoutes).not.toHaveBeenCalled();
    const full = Array.from({ length: MAX_ROUTES }, (_, i) => ({ event: 'warning', channelId: `c${String(i)}` }));
    const source = { getRoutes: vi.fn(() => Promise.resolve(full)), putRoutes: vi.fn(() => Promise.resolve([])) };
    await expect(routeCriticalTo(source, NEW)).rejects.toBeInstanceOf(RoutesFull);
    expect(source.putRoutes).not.toHaveBeenCalled();
  });

  it('a failed read writes nothing; a failed write is passed on', async () => {
    const down = { getRoutes: vi.fn(() => Promise.reject(new Error('down'))), putRoutes: vi.fn(() => Promise.resolve([])) };
    await expect(routeCriticalTo(down, NEW)).rejects.toThrow('down');
    expect(down.putRoutes).not.toHaveBeenCalled();
    const refused = { getRoutes: vi.fn(() => Promise.resolve([])), putRoutes: vi.fn(() => Promise.reject(new Error('refused'))) };
    await expect(routeCriticalTo(refused, NEW)).rejects.toThrow('refused');
  });
});
