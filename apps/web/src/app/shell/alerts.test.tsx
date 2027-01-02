// @vitest-environment jsdom
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvalidationBatcher, resourcesForEvent } from '../api/invalidation';
import { DEMO_COMPANY_ID, DEMO_ENV_PROD_ID, DEMO_USER_ID } from '../session/fake';
import { renderApp, takeUnexpectedErrors } from '../test/helpers';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { counterTitle, FAVICON, faviconStatus, NOTIFICATION_ICON } from './alerts';
import { MAX_SEEN, newArrivals, readTriggeredPage, type WatchedIncident } from './watch';
import { writePrefs } from './desktop';

interface Shown { title: string; body: string | undefined; tag: string | undefined; onclick: (() => void) | null }

/** The browser Notification API as far as the panel uses it; `permission` is what the person answered. */
class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static shown: Shown[] = [];
  static requestPermission(): Promise<NotificationPermission> { return Promise.resolve(FakeNotification.permission); }
  onclick: (() => void) | null = null;
  constructor(title: string, options?: NotificationOptions) {
    const entry: Shown = { title, body: options?.body, tag: options?.tag, onclick: null };
    FakeNotification.shown.push(entry);
    // the handler is assigned after construction: read it through the entry
    queueMicrotask(() => { entry.onclick = this.onclick; });
  }
  close(): void { /* nothing to close */ }
}

interface Row { id: string; number: number; severity: 'warning' | 'critical'; title: string; env_id?: string; status?: string }

const row = (n: number, severity: Row['severity'], title = `incident ${String(n)}`): Row => ({
  id: `00000000-0000-4000-8000-00000000${String(n).padStart(4, '0')}`,
  number: n,
  severity,
  title,
  env_id: DEMO_ENV_PROD_ID,
  status: 'triggered',
});

interface Server {
  incidents: Row[];
  shift: () => Response;
  calls: string[];
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function server(incidents: Row[] = []): Server {
  return { incidents, shift: () => json({ on_shift: true, until: null }), calls: [] };
}

async function open(s: Server) {
  const fetchFn: typeof fetch = (input) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
    s.calls.push(`${url.pathname}${url.search}`);
    if (url.pathname.endsWith('/me/shift')) return Promise.resolve(s.shift());
    if (url.pathname.endsWith('/incidents')) return Promise.resolve(json({ items: s.incidents, next_cursor: null }));
    return Promise.resolve(json({ error: { code: 'not_found', message: 'x' } }, 404));
  };
  return renderApp({ boot: { fetch: fetchFn } });
}

/** What the WebSocket handler does on an event (app/api/realtime.ts): invalidate the resources of its type. */
function event(app: Awaited<ReturnType<typeof open>>, type: string): void {
  const batcher = new InvalidationBatcher(app.app.queryClient, DEMO_COMPANY_ID);
  batcher.add({ resources: new Set(resourcesForEvent(type)), envId: DEMO_ENV_PROD_ID });
  batcher.flush();
  batcher.dispose();
}
const incidentOpened = (app: Awaited<ReturnType<typeof open>>): void => { event(app, 'incident.opened'); };
const shiftCalls = (s: Server): number => s.calls.filter((c) => c.includes('/me/shift')).length;
const ON = (): Response => json({ on_shift: true, until: null });
const OFF = (): Response => json({ on_shift: false, until: null });

const switchOn = (snoozedUntil: number | null = null): void => { writePrefs(DEMO_USER_ID, { enabled: true, snoozedUntil }); };
const iconLink = (): HTMLLinkElement | null => document.head.querySelector('link[rel="icon"][data-dozor-alert]');
const watched = (s: Server): string[] => s.calls.filter((c) => c.includes('/incidents?'));
/**
 * The alerts have their baseline: the shift was read and the open incidents too. The incident card (T-559) reads the same shared
 * query from the start, so the read the alerts use may be the card's one in flight (deduplicated) or their own right after.
 */
async function alertsBaseline(s: Server): Promise<void> {
  await waitFor(() => { expect(shiftCalls(s)).toBeGreaterThan(0); expect(watched(s).length).toBeGreaterThan(0); });
  await new Promise((r) => setTimeout(r, 100));
}
/** The card's own first read (T-559): at most one, whatever the alerts decide. */
const cardReadsOnly = (s: Server): void => { expect(watched(s).length).toBeLessThanOrEqual(1); };

beforeEach(() => {
  localStorage.clear();
  document.title = '';
  FakeNotification.permission = 'granted';
  FakeNotification.shown = [];
  vi.stubGlobal('Notification', FakeNotification);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  expect(takeUnexpectedErrors()).toEqual([]);
});

describe('M13: incident events reach shouldNotify', () => {
  it('what was open at start is the baseline; a new incident after an event is a notification, the tab counts and the icon blinks', async () => {
    const s = server([row(1, 'warning')]);
    switchOn();
    const app = await open(s);
    await waitFor(() => { expect(document.title).toMatch(/^\(1\) /); });
    expect(watched(s)[0]).toContain('status=triggered');
    expect(FakeNotification.shown).toEqual([]);
    expect(iconLink()?.href).toMatch(/\/favicon-incident\.svg$/);

    s.incidents = [row(2, 'critical', 'gateway не отвечает'), row(1, 'warning')];
    incidentOpened(app);
    await waitFor(() => { expect(FakeNotification.shown).toHaveLength(1); });
    expect(FakeNotification.shown[0]).toMatchObject({ title: 'Critical: gateway не отвечает', body: 'INC-2 · production', tag: `dozor-incident-${row(2, 'critical').id}` });
    await waitFor(() => { expect(document.title).toMatch(/^\(2\) /); });

    // a click on the notification opens the incident
    await waitFor(() => { expect(FakeNotification.shown[0]?.onclick).not.toBeNull(); });
    FakeNotification.shown[0]?.onclick?.();
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe(`/incidents/${row(2, 'critical').id}`); });

    // the same answer again announces nothing twice
    incidentOpened(app);
    await waitFor(() => { expect(watched(s).length).toBeGreaterThanOrEqual(3); });
    expect(FakeNotification.shown).toHaveLength(1);
  });

  it('the counter survives a new page title and goes when the switch is turned off (title and icon restored)', async () => {
    const s = server([row(1, 'critical')]);
    switchOn();
    const app = await open(s);
    await waitFor(() => { expect(document.title).toMatch(/^\(1\) .*Dozor$/); });
    void app.app.router.navigate({ to: '/team' });
    await waitFor(() => { expect(document.title).toMatch(/^\(1\) .*Dozor$/); });
    expect(document.title).not.toMatch(/Инциденты/);
    writePrefs(DEMO_USER_ID, { enabled: false, snoozedUntil: null });
    await waitFor(() => { expect(document.title).not.toMatch(/^\(/); });
    expect(iconLink()).toBeNull();
  });

  it('a snooze mutes the warnings, never a critical one (Q-40)', async () => {
    const s = server([]);
    switchOn(Date.now() + 3_600_000);
    const app = await open(s);
    await alertsBaseline(s);
    s.incidents = [row(3, 'warning'), row(4, 'critical')];
    incidentOpened(app);
    await waitFor(() => { expect(FakeNotification.shown).toHaveLength(1); });
    expect(FakeNotification.shown[0]?.title).toBe('Critical: incident 4');
    await waitFor(() => { expect(document.title).toMatch(/^\(1\) /); });
  });

  it('many at once are one summary, not a flood', async () => {
    const s = server([]);
    switchOn();
    const app = await open(s);
    await alertsBaseline(s);
    s.incidents = [5, 6, 7, 8, 9].map((n) => row(n, 'critical'));
    incidentOpened(app);
    await waitFor(() => { expect(FakeNotification.shown).toHaveLength(1); });
    expect(FakeNotification.shown[0]).toMatchObject({ title: '5 новых инцидентов', tag: 'dozor-incidents' });
  });
});

describe('M13: cached answers of an earlier period never alert (review)', () => {
  it('off shift, a new incident, back on shift: the incident opened in the gap is the baseline, not an alert', async () => {
    const s = server([row(1, 'critical')]);
    switchOn();
    const app = await open(s);
    await waitFor(() => { expect(document.title).toMatch(/^\(1\) /); });
    s.shift = OFF;
    event(app, 'schedule.changed');
    await waitFor(() => { expect(document.title).not.toMatch(/^\(/); });
    s.incidents = [row(2, 'critical'), row(1, 'critical')];
    s.shift = ON;
    const before = watched(s).length;
    event(app, 'schedule.changed');
    await waitFor(() => { expect(document.title).toMatch(/^\(2\) /); });
    expect(watched(s).length).toBeGreaterThan(before);
    await new Promise((r) => setTimeout(r, 100));
    expect(FakeNotification.shown).toEqual([]);
  });

  it('the switch turned on again: a cached "on shift" does not alert before /me/shift is read again', async () => {
    const s = server([row(1, 'critical')]);
    switchOn();
    await open(s);
    await waitFor(() => { expect(document.title).toMatch(/^\(1\) /); });
    writePrefs(DEMO_USER_ID, { enabled: false, snoozedUntil: null });
    await waitFor(() => { expect(document.title).not.toMatch(/^\(/); });
    s.shift = OFF;
    s.incidents = [row(2, 'critical'), row(1, 'critical')];
    const before = shiftCalls(s);
    const incidentsBefore = watched(s).length;
    switchOn();
    await waitFor(() => { expect(shiftCalls(s)).toBeGreaterThan(before); });
    await new Promise((r) => setTimeout(r, 150));
    expect(FakeNotification.shown).toEqual([]);
    expect(watched(s).length).toBe(incidentsBefore);
    expect(document.title).not.toMatch(/^\(/);
    expect(iconLink()).toBeNull();
  });

  it('a shift read well, then a 500 on the refetch: the counter and the icon go, nothing is shown', async () => {
    const s = server([row(1, 'critical')]);
    switchOn();
    const app = await open(s);
    await waitFor(() => { expect(document.title).toMatch(/^\(1\) /); });
    expect(iconLink()).not.toBeNull();
    s.shift = () => json({ error: { code: 'internal', message: 'x' } }, 500);
    s.incidents = [row(2, 'critical'), row(1, 'critical')];
    event(app, 'schedule.changed');
    await waitFor(() => { expect(document.title).not.toMatch(/^\(/); });
    expect(iconLink()).toBeNull();
    incidentOpened(app);
    await new Promise((r) => setTimeout(r, 150));
    expect(FakeNotification.shown).toEqual([]);
  });
});

describe('M13: a shift that ends while the tab is hidden (review round 2)', () => {
  const hide = (): void => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('visibilitychange'));
  };
  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('the shift flips to off: the hidden tab reads it on its poll and notifies nothing', async () => {
    const s = server([row(1, 'critical')]);
    switchOn();
    // installed before the app, so that the poll and the shift-end timers are fake ones
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const app = await open(s);
    await waitFor(() => { expect(document.title).toMatch(/^\(1\) /); });
    hide();
    s.shift = OFF;
    const before = shiftCalls(s);
    await vi.advanceTimersByTimeAsync(61_000);
    await waitFor(() => { expect(shiftCalls(s)).toBeGreaterThan(before); });
    await waitFor(() => { expect(document.title).not.toMatch(/^\(/); });
    s.incidents = [row(2, 'critical'), row(1, 'critical')];
    incidentOpened(app);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeNotification.shown).toEqual([]);
    expect(iconLink()).toBeNull();
  });

  it('the `until` of the shift passes: off shift by the clock, even while the server still says on shift', async () => {
    const s = server([row(1, 'critical')]);
    const until = new Date(Date.now() + 5000).toISOString();
    s.shift = () => json({ on_shift: true, until });
    switchOn();
    // installed before the app, so that the poll and the shift-end timers are fake ones
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const app = await open(s);
    await waitFor(() => { expect(document.title).toMatch(/^\(1\) /); });
    hide();
    await vi.advanceTimersByTimeAsync(6000);
    await waitFor(() => { expect(document.title).not.toMatch(/^\(/); });
    s.incidents = [row(2, 'critical'), row(1, 'critical')];
    incidentOpened(app);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeNotification.shown).toEqual([]);
    expect(iconLink()).toBeNull();
  });
});

describe('M13: deny by default', () => {
  it('switch off: nothing of the alerts is read (the card reads the open incidents once), nothing is shown', async () => {
    const s = server([row(1, 'critical')]);
    await open(s);
    await new Promise((r) => setTimeout(r, 100));
    expect(shiftCalls(s)).toBe(0);
    cardReadsOnly(s);
    expect(document.title).not.toMatch(/^\(/);
    expect(iconLink()).toBeNull();
  });

  it.each(['default', 'denied'] as const)('permission %s: nothing of the alerts is read', async (permission) => {
    FakeNotification.permission = permission;
    const s = server([row(1, 'critical')]);
    switchOn();
    await open(s);
    await new Promise((r) => setTimeout(r, 100));
    expect(shiftCalls(s)).toBe(0);
    cardReadsOnly(s);
  });

  it('a browser without notifications: nothing is read', async () => {
    vi.unstubAllGlobals();
    const s = server([row(1, 'critical')]);
    switchOn();
    await open(s);
    await new Promise((r) => setTimeout(r, 100));
    expect(s.calls).not.toContainEqual(expect.stringContaining('/me/shift'));
  });

  it.each([
    ['off shift', () => json({ on_shift: false, until: null })],
    ['a shift that cannot be read (isError)', () => json({ error: { code: 'internal', message: 'x' } }, 500)],
    ['an unreadable shift answer', () => json({ on_shift: 'yes' })],
  ])('%s: the alerts do not read the incidents, no counter, no icon', async (_name, shift) => {
    const s = server([row(1, 'critical')]);
    s.shift = shift;
    switchOn();
    await open(s);
    await waitFor(() => { expect(s.calls.filter((c) => c.includes('/me/shift')).length).toBeGreaterThan(0); });
    await new Promise((r) => setTimeout(r, 100));
    cardReadsOnly(s);
    expect(document.title).not.toMatch(/^\(/);
    expect(iconLink()).toBeNull();
    expect(FakeNotification.shown).toEqual([]);
  });
});

describe('alerts helpers', () => {
  it('reads only complete triggered items; a non-page is an error', () => {
    const good = row(1, 'critical');
    expect(readTriggeredPage({ items: [good, { ...good, id: '' }, { ...good, id: 'not-a-uuid' }, { ...good, id: `${good.id}/../x` }, { ...good, severity: 'info' }, { ...good, status: 'resolved' }, { ...good, number: 0 }, null] })).toEqual([
      { id: good.id, number: 1, envId: DEMO_ENV_PROD_ID, severity: 'critical', title: 'incident 1', startedAt: null, manual: false },
    ]);
    expect(() => readTriggeredPage({})).toThrow();
    expect(() => readTriggeredPage(null)).toThrow();
  });

  it('the first look is the baseline; later only new ids; the memory is bounded', () => {
    const a: WatchedIncident = { id: 'a', number: 1, envId: null, severity: 'warning', title: 'a', startedAt: null, manual: false };
    const b: WatchedIncident = { ...a, id: 'b', number: 2 };
    const first = newArrivals(null, [a]);
    expect(first.fresh).toEqual([]);
    const second = newArrivals(first.seen, [b, a]);
    expect(second.fresh).toEqual([b]);
    expect(newArrivals(second.seen, [b, a]).fresh).toEqual([]);
    const full = new Set(Array.from({ length: MAX_SEEN }, (_, i) => `x${String(i)}`));
    expect(newArrivals(full, [b]).seen).toEqual(new Set(['b']));
  });

  it('the title counter is "(N) title", at most 99+, and never stacks', () => {
    expect(counterTitle('Dozor', 1)).toBe('(1) Dozor');
    expect(counterTitle('(1) Dozor', 3)).toBe('(3) Dozor');
    expect(counterTitle('(99+) Dozor', 0)).toBe('Dozor');
    expect(counterTitle('Dozor', 120)).toBe('(99+) Dozor');
    expect(counterTitle('Dozor', Number.NaN)).toBe('Dozor');
  });

  it('the live favicon: no link beats incidents, open incidents beat ok; the icons are files of public/ (T-483)', () => {
    expect(faviconStatus({ open: 0, online: true, link: 'live' })).toBe('ok');
    expect(faviconStatus({ open: 0, online: true, link: 'unknown' })).toBe('ok');
    expect(faviconStatus({ open: 3, online: true, link: 'live' })).toBe('incident');
    expect(faviconStatus({ open: 3, online: true, link: 'down' })).toBe('offline');
    expect(faviconStatus({ open: 0, online: false, link: 'live' })).toBe('offline');
    const root = join(process.cwd(), 'public');
    for (const file of [...Object.values(FAVICON), NOTIFICATION_ICON]) expect(existsSync(join(root, file)), file).toBe(true);
  });
});
