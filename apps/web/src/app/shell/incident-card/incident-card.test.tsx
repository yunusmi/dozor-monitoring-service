// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvalidationBatcher, resourcesForEvent } from '../../api/invalidation';
import { setLinkState } from '../../api/link';
import { DEMO_COMPANY_ID, DEMO_ENV_PROD_ID, DEMO_USER_ID } from '../../session/fake';
import { renderApp, snapshotWithRole, takeUnexpectedErrors } from '../../test/helpers';
import { readPrefs } from '../desktop';
import type { WatchedIncident } from '../watch';
import { createFakeCardSource, DEMO_CARD_INCIDENT_ID } from './fake';
import { canTake, cardArrivals, CLOSE_AFTER_MS, isStatusFailure, minutesDown, nextShown, readCardDetail, readExpectedStatus, readLastFailure, readMemberNames, serviceOf } from './model';

const OTHER_ID = '00000000-0000-4000-8000-0000000000c9';
const id = (n: number): string => `00000000-0000-4000-8000-00000000${String(n).padStart(4, '0')}`;
const STARTED = '2027-01-02T11:12:00.000Z';

interface Row { id: string; number: number; severity: 'warning' | 'critical'; title: string; env_id: string; status: string; started_at: string; manual: boolean }
const row = (n: number, severity: Row['severity'] = 'critical', title = `svc-${String(n)} · http`): Row => ({
  id: id(n), number: n, severity, title, env_id: DEMO_ENV_PROD_ID, status: 'triggered', started_at: STARTED, manual: false,
});

interface Detail { status: string; acked_by: string | null; started_at: string; resolved_at: string | null; root_service_id: string | null; events: unknown[]; root_check_id?: string; env_id?: string; grouped_into?: string; title?: string }

interface Server {
  incidents: Row[];
  details: Map<string, Detail>;
  ack: (incidentId: string) => Response;
  shift: () => Response;
  calls: string[];
  posts: { path: string; key: string | null; body: string }[];
  /** `GET /checks/{id}/results` and `GET /checks/{id}` of the failing check. */
  results: () => Response;
  check: () => Response;
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function server(incidents: Row[] = []): Server {
  const s: Server = {
    incidents,
    details: new Map(),
    shift: () => json({ on_shift: false, until: null }),
    calls: [],
    posts: [],
    results: () => json({ error: { code: 'not_found', message: 'x' } }, 404),
    check: () => json({ error: { code: 'not_found', message: 'x' } }, 404),
    ack: (incidentId) => {
      const d = detailOf(s, incidentId);
      d.status = 'acknowledged';
      d.acked_by = DEMO_USER_ID;
      return json({ ...d, events: undefined });
    },
  };
  return s;
}

function detailOf(s: Server, incidentId: string): Detail {
  let d = s.details.get(incidentId);
  if (d === undefined) {
    d = { status: 'triggered', acked_by: null, started_at: STARTED, resolved_at: null, root_service_id: null, events: [] };
    s.details.set(incidentId, d);
  }
  return d;
}

async function open(s: Server, options: Parameters<typeof renderApp>[0] = {}) {
  const fetchFn: typeof fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
    const path = url.pathname.replace(/^\/api\/v1/, '');
    s.calls.push(`${path}${url.search}`);
    if (path === '/me/shift') return Promise.resolve(s.shift());
    if (path === '/incidents') return Promise.resolve(json({ items: s.incidents, next_cursor: null }));
    if (path === `/orgs/${DEMO_COMPANY_ID}/members`) return Promise.resolve(json({ items: [{ user_id: OTHER_ID, email: 'igor@acme.test', name: 'Игорь', role: 'engineer', env_scope: null, teams: [] }] }));
    const ack = /^\/incidents\/([^/]+)\/ack$/.exec(path);
    if (ack?.[1] !== undefined && init?.method === 'POST') {
      const headers = new Headers(init.headers);
      s.posts.push({ path, key: headers.get('Idempotency-Key'), body: typeof init.body === 'string' ? init.body : '' });
      return Promise.resolve(s.ack(ack[1]));
    }
    if (/^\/checks\/[^/]+\/results$/.test(path)) return Promise.resolve(s.results());
    if (/^\/checks\/[^/]+$/.test(path)) return Promise.resolve(s.check());
    const one = /^\/incidents\/([^/]+)$/.exec(path);
    if (one?.[1] !== undefined) return Promise.resolve(json(detailOf(s, one[1])));
    return Promise.resolve(json({ error: { code: 'not_found', message: 'x' } }, 404));
  };
  return renderApp({ ...options, boot: { fetch: fetchFn, ...options.boot } });
}

type App = Awaited<ReturnType<typeof open>>;

/** What the WebSocket handler does on an event (app/api/realtime.ts): invalidate the resources of its type. */
function event(app: App, type: string): void {
  const batcher = new InvalidationBatcher(app.app.queryClient, DEMO_COMPANY_ID);
  batcher.add({ resources: new Set(resourcesForEvent(type)), envId: DEMO_ENV_PROD_ID });
  batcher.flush();
  batcher.dispose();
}

/** A (re)connection of the socket asks for everything again (realtime.ts requestResync). */
function resync(app: App): void {
  const batcher = new InvalidationBatcher(app.app.queryClient, DEMO_COMPANY_ID);
  batcher.add({ resources: 'all', envId: null });
  batcher.flush();
  batcher.dispose();
}

const watched = (s: Server): number => s.calls.filter((c) => c.startsWith('/incidents?')).length;
const card = (): HTMLElement | null => document.querySelector('.app-incident-card');
async function baseline(s: Server): Promise<void> {
  await waitFor(() => { expect(watched(s)).toBeGreaterThan(0); });
  await new Promise((r) => setTimeout(r, 50));
}

class FakeNotification {
  static permission: NotificationPermission = 'default';
  static requests = 0;
  static answer: NotificationPermission = 'granted';
  static requestPermission(): Promise<NotificationPermission> {
    FakeNotification.requests += 1;
    FakeNotification.permission = FakeNotification.answer;
    return Promise.resolve(FakeNotification.answer);
  }
  close(): void { /* nothing */ }
}

beforeEach(() => {
  localStorage.clear();
  document.title = '';
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setLinkState('unknown');
  expect(takeUnexpectedErrors()).toEqual([]);
});

describe('T-559: the incident card of the panel', () => {
  it('what was open before the page loaded is no card; a new critical one is, within the live event; the focus stays', async () => {
    const s = server([row(1)]);
    const app = await open(s);
    await baseline(s);
    expect(card()).toBeNull();
    const focused = document.activeElement;

    s.incidents = [row(2, 'critical', 'payments-api · http'), row(1)];
    event(app, 'incident.opened');
    const alert = await screen.findByRole('alert');
    expect(alert?.textContent).toContain('payments-api не отвечает');
    // the since line (in the profile's time zone) with the environment
    expect(alert?.textContent).toMatch(/^payments-api не отвечаетС \d\d:\d\d, production$/);
    expect(document.activeElement).toBe(focused);
    const box = card();
    if (box === null) throw new Error('no card');
    expect(within(box).getByRole('button', { name: 'Беру' })).toBeTruthy();
    expect(within(box).getByRole('link', { name: 'Открыть' }).getAttribute('href')).toBe(`/incidents/${id(2)}`);
    // the card adds no poll: nothing more is read without an event
    const reads = watched(s);
    await new Promise((r) => setTimeout(r, 200));
    expect(watched(s)).toBe(reads);
  });

  it('a new warning is no card', async () => {
    const s = server([]);
    const app = await open(s);
    await baseline(s);
    s.incidents = [row(3, 'warning')];
    event(app, 'incident.opened');
    await waitFor(() => { expect(watched(s)).toBeGreaterThan(1); });
    await new Promise((r) => setTimeout(r, 50));
    expect(card()).toBeNull();
  });

  it('two failures at once are ONE card with the number and the link to the list', async () => {
    const s = server([]);
    const app = await open(s);
    await baseline(s);
    s.incidents = [row(4, 'critical', 'orders · http'), row(5, 'critical', 'auth · tcp')];
    event(app, 'incident.opened');
    const alert = await screen.findByRole('alert');
    expect(alert?.textContent).toContain('Упало сразу 2');
    expect(alert?.textContent).toContain('orders, auth');
    expect(document.querySelectorAll('.app-incident-card')).toHaveLength(1);
    const box = card();
    if (box === null) throw new Error('no card');
    expect(within(box).getByRole('link', { name: 'Открыть список' }).getAttribute('href')).toBe('/incidents');
    expect(within(box).queryByRole('button', { name: 'Беру' })).toBeNull();

    // one of them is taken: the card becomes the other one's
    s.incidents = [row(5, 'critical', 'auth · tcp')];
    event(app, 'incident.acked');
    await waitFor(() => { expect(screen.getByRole('alert')?.textContent).toContain('auth не отвечает'); });
  });

  it('"Беру" takes it with an Idempotency-Key, the card says it is yours (status) and closes by itself', async () => {
    const s = server([]);
    const app = await open(s);
    await baseline(s);
    s.incidents = [row(6)];
    event(app, 'incident.opened');
    const take = await screen.findByRole('button', { name: 'Беру' });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(take);
    await waitFor(() => { expect(card()?.querySelector('[role=status]')?.textContent).toBe('Инцидент вашКоманда видит, что вы занялись'); });
    expect(s.posts).toEqual([{ path: `/incidents/${id(6)}/ack`, key: expect.any(String) as string, body: JSON.stringify({ source: 'web' }) }]);
    expect(s.posts[0]?.key).not.toBe('');
    await vi.advanceTimersByTimeAsync(CLOSE_AFTER_MS + 100);
    await waitFor(() => { expect(card()).toBeNull(); });
    void app;
  });

  it('taken by somebody else: the card says who and closes', async () => {
    const s = server([]);
    const app = await open(s);
    await baseline(s);
    s.incidents = [row(7, 'critical', 'catalog · http')];
    event(app, 'incident.opened');
    await screen.findByRole('alert');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const d = detailOf(s, id(7));
    d.status = 'acknowledged';
    d.acked_by = OTHER_ID;
    s.incidents = [];
    event(app, 'incident.acked');
    await waitFor(() => { expect(card()?.querySelector('[role=status]')?.textContent).toBe('Разбирается Игорь'); });
    expect(screen.queryByRole('button', { name: 'Беру' })).toBeNull();
    await vi.advanceTimersByTimeAsync(CLOSE_AFTER_MS + 100);
    await waitFor(() => { expect(card()).toBeNull(); });
  });

  it('"Беру" answered 409 (somebody was faster): the card reads it again and says who', async () => {
    const s = server([]);
    s.ack = (incidentId) => {
      const d = detailOf(s, incidentId);
      d.status = 'acknowledged';
      d.acked_by = OTHER_ID;
      return json({ error: { code: 'conflict', message: 'x' } }, 409);
    };
    const app = await open(s);
    await baseline(s);
    s.incidents = [row(8)];
    event(app, 'incident.opened');
    fireEvent.click(await screen.findByRole('button', { name: 'Беру' }));
    await waitFor(() => { expect(card()?.textContent).toContain('Разбирается Игорь'); });
  });

  it('"Беру" fails otherwise: the card stays and says so inside its alert', async () => {
    const s = server([]);
    s.ack = () => json({ error: { code: 'internal', message: 'x' } }, 500);
    const app = await open(s);
    await baseline(s);
    s.incidents = [row(9)];
    event(app, 'incident.opened');
    fireEvent.click(await screen.findByRole('button', { name: 'Беру' }));
    await waitFor(() => { expect(screen.getByRole('alert')?.textContent).toContain('Не получилось взять инцидент'); });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Беру' }).disabled).toBe(false);
  });

  it('working again: "снова работает" with the minutes down', async () => {
    const s = server([]);
    const app = await open(s);
    await baseline(s);
    s.incidents = [row(10, 'critical', 'cdn · http')];
    event(app, 'incident.opened');
    await screen.findByRole('alert');
    const d = detailOf(s, id(10));
    d.status = 'resolved';
    d.resolved_at = '2027-01-02T11:26:00.000Z';
    s.incidents = [];
    event(app, 'incident.resolved');
    await waitFor(() => { expect(card()?.textContent).toContain('cdn снова работаетНе отвечал 14 минут'); });
  });

  it('a role that may not take it (viewer) sees no "Беру", only "Открыть"', async () => {
    const s = server([]);
    const app = await open(s, { fake: { snapshot: snapshotWithRole('viewer') } });
    await baseline(s);
    s.incidents = [row(11)];
    event(app, 'incident.opened');
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: 'Беру' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Открыть' })).toBeTruthy();
  });

  it('the connection drops: the card stays; what opened in the gap comes with the resync of the reconnection', async () => {
    const s = server([]);
    const app = await open(s);
    await baseline(s);
    s.incidents = [row(12, 'critical', 'search · http')];
    event(app, 'incident.opened');
    await screen.findByRole('alert');
    setLinkState('down');
    s.incidents = [row(13, 'critical', 'mail · smtp'), row(12, 'critical', 'search · http')];
    await new Promise((r) => setTimeout(r, 100));
    // no event while down, and no poll: the card is as it was
    expect(screen.getByRole('alert')?.textContent).toContain('search не отвечает');
    setLinkState('live');
    resync(app);
    await waitFor(() => { expect(screen.getByRole('alert')?.textContent).toContain('Упало сразу 2'); });
  });

  it('closes by its button and by Escape; the focus goes to the page, not to nowhere', async () => {
    const s = server([]);
    const app = await open(s);
    await baseline(s);
    s.incidents = [row(14)];
    event(app, 'incident.opened');
    await screen.findByRole('alert');
    const take = screen.getByRole('button', { name: 'Беру' });
    take.focus();
    fireEvent.keyDown(take, { key: 'Escape' });
    await waitFor(() => { expect(card()).toBeNull(); });
    expect(document.activeElement?.id).toBe('main');

    s.incidents = [row(15), row(14)];
    event(app, 'incident.opened');
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    await waitFor(() => { expect(card()).toBeNull(); });
  });

  it('phone width 390: the card is there with the 44px touch buttons', async () => {
    const s = server([]);
    const app = await open(s, { width: 390 });
    await baseline(s);
    s.incidents = [row(16)];
    event(app, 'incident.opened');
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: 'Беру' }).className).toContain('dz-btn-touch');
    expect(screen.getByRole('link', { name: 'Открыть' }).className).toContain('dz-btn-touch');
  });

  it('the second line is the check error (WB1): "Приходит 503 вместо 200", read as the incident page reads it; no cause unless grouped', async () => {
    const s = server([]);
    const checkId = id(950);
    s.results = () => json({ points: [
      { time: '2027-01-02T11:13:00.000Z', env_id: DEMO_ENV_PROD_ID, location: 'fra', ok: false, outcome: 'fail', latency_ms: 80, status: 503, error: 'HTTP 503' },
      { time: '2027-01-02T11:14:00.000Z', env_id: DEMO_ENV_PROD_ID, location: 'fra', ok: false, outcome: 'no_data', latency_ms: null, status: null, error: null },
      { time: '2027-01-02T11:12:00.000Z', env_id: DEMO_ENV_PROD_ID, location: 'fra', ok: false, outcome: 'fail', latency_ms: 80, status: 500, error: 'HTTP 500' },
    ] });
    s.check = () => json({ id: checkId, kind: 'http', config: { method: 'GET', path: '/health', expect: { status: 200 } } });
    const app = await open(s);
    await baseline(s);
    s.incidents = [row(18, 'critical', 'payments-api · http')];
    Object.assign(detailOf(s, id(18)), { root_check_id: checkId, env_id: DEMO_ENV_PROD_ID });
    event(app, 'incident.opened');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('payments-api не отвечаетПриходит 503 вместо 200');
    const results = s.calls.find((c) => c.startsWith(`/checks/${checkId}/results`)) ?? '';
    expect(new URLSearchParams(results.split('?')[1]).get('env')).toBe(DEMO_ENV_PROD_ID);
    expect(new URLSearchParams(results.split('?')[1]).get('from')).toBe(STARTED);
    // the labelled region that holds the card
    expect(screen.getByRole('region', { name: 'Новые сбои' }).contains(alert)).toBe(true);
  });

  it('"Похоже, из-за …" only when the engine grouped it into another incident; another error is shown as it came', async () => {
    const s = server([]);
    s.results = () => json({ points: [{ time: '2027-01-02T11:13:00.000Z', env_id: DEMO_ENV_PROD_ID, location: 'fra', ok: false, outcome: 'fail', latency_ms: null, status: null, error: 'connect ECONNREFUSED\u202e 10.0.0.5:5432' }] });
    const app = await open(s);
    await baseline(s);
    s.incidents = [row(19, 'critical', 'orders · http')];
    Object.assign(detailOf(s, id(19)), { root_check_id: id(951), env_id: DEMO_ENV_PROD_ID, grouped_into: id(20) });
    Object.assign(detailOf(s, id(20)), { title: 'postgres-main · tcp' });
    event(app, 'incident.opened');
    const alert = await screen.findByRole('alert');
    // the bidi override is dropped: a hostile text cannot reorder the line
    expect(alert.textContent).toBe('orders не отвечаетconnect ECONNREFUSED 10.0.0.5:5432. Похоже, из-за postgres-main');
  });

  it('the error cannot be read: the card falls back to since when and where', async () => {
    const s = server([]);
    s.results = () => json({ error: { code: 'internal', message: 'x' } }, 500);
    const app = await open(s);
    await baseline(s);
    s.incidents = [row(21, 'critical', 'cdn · http')];
    Object.assign(detailOf(s, id(21)), { root_check_id: id(952), env_id: DEMO_ENV_PROD_ID });
    event(app, 'incident.opened');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/^cdn не отвечаетС \d\d:\d\d, production$/);
  });

  it('English', async () => {
    localStorage.setItem('dozor.locale', 'en');
    const s = server([]);
    const app = await open(s);
    await baseline(s);
    s.incidents = [row(17, 'critical', 'payments-api · http')];
    detailOf(s, id(17)).events = [
      { id: id(900), at: STARTED, type: 'grouped', actor_id: null, data: { checkId: id(901), serviceId: id(902) } },
      { id: id(903), at: STARTED, type: 'grouped', actor_id: null, data: { checkId: id(904), serviceId: id(905) } },
    ];
    event(app, 'incident.opened');
    const alert = await screen.findByRole('alert');
    expect(alert?.textContent).toContain('payments-api is down');
    await waitFor(() => { expect(alert?.textContent).toContain('2 services are down with it'); });
    expect(screen.getByRole('button', { name: 'Take it' })).toBeTruthy();
  });
});

describe('T-559: the one-time offer of browser notifications', () => {
  beforeEach(() => {
    FakeNotification.permission = 'default';
    FakeNotification.answer = 'granted';
    FakeNotification.requests = 0;
    vi.stubGlobal('Notification', FakeNotification);
  });

  it('on shift: offered; the browser is asked only on "Включить"; granted turns the alerts on', async () => {
    const s = server([]);
    s.shift = () => json({ on_shift: true, until: null });
    await open(s);
    await screen.findByText('Сегодня ваша смена. Показывать сбои, даже когда открыта другая вкладка?');
    expect(FakeNotification.requests).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Включить' }));
    await waitFor(() => { expect(screen.queryByText(/Сегодня ваша смена/)).toBeNull(); });
    expect(FakeNotification.requests).toBe(1);
    expect(readPrefs(DEMO_USER_ID, Date.now()).enabled).toBe(true);
  });

  it('a refusal in the browser is remembered by it: the offer goes and does not come back', async () => {
    FakeNotification.answer = 'denied';
    const s = server([]);
    s.shift = () => json({ on_shift: true, until: null });
    await open(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Включить' }));
    await waitFor(() => { expect(screen.queryByText(/Сегодня ваша смена/)).toBeNull(); });
    expect(readPrefs(DEMO_USER_ID, Date.now()).enabled).toBe(false);
    cleanup();
    await open(s);
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.queryByText(/Сегодня ваша смена/)).toBeNull();
  });

  it('"Не нужно" is remembered: no browser prompt, and not offered again', async () => {
    const s = server([]);
    s.shift = () => json({ on_shift: true, until: null });
    await open(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Не нужно' }));
    await waitFor(() => { expect(screen.queryByText(/Сегодня ваша смена/)).toBeNull(); });
    expect(FakeNotification.requests).toBe(0);
    cleanup();
    const before = s.calls.filter((c) => c === '/me/shift').length;
    await open(s);
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.queryByText(/Сегодня ваша смена/)).toBeNull();
    // not even asked whether they are on shift
    expect(s.calls.filter((c) => c === '/me/shift').length).toBe(before);
  });

  it('off shift: not offered', async () => {
    const s = server([]);
    await open(s);
    await waitFor(() => { expect(s.calls).toContain('/me/shift'); });
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.queryByText(/Сегодня ваша смена/)).toBeNull();
  });
});

describe('T-559: the demo source', () => {
  it('nothing at first, then the WB1 incident (503 instead of 200, likely postgres-main) that "Беру" takes as the demo user; off shift', async () => {
    vi.useFakeTimers();
    const changed = vi.fn();
    const fake = createFakeCardSource(changed, 1000);
    const signal = new AbortController().signal;
    expect(await fake.watch(signal)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(changed).toHaveBeenCalledTimes(1);
    expect((await fake.watch(signal)).map((i) => i.id)).toEqual([DEMO_CARD_INCIDENT_ID]);
    const shown = await fake.detail(DEMO_CARD_INCIDENT_ID, signal);
    expect(shown.groupedInto).not.toBeNull();
    expect((await fake.detail(shown.groupedInto ?? '', signal)).title).toBe('postgres-main · tcp');
    expect(await fake.lastFailure(shown.rootCheckId ?? '', DEMO_ENV_PROD_ID, null, signal)).toEqual({ error: 'HTTP 503', status: 503 });
    expect(await fake.expectedStatus(shown.rootCheckId ?? '', signal)).toBe('200');
    expect((await fake.shift(signal)).onShift).toBe(false);
    expect((await fake.ack(DEMO_CARD_INCIDENT_ID, 'k')).ackedBy).toBe(DEMO_USER_ID);
    expect(await fake.watch(signal)).toEqual([]);
    fake.stop();
  });
});

describe('T-559: the model', () => {
  const w = (n: number, severity: WatchedIncident['severity'] = 'critical'): WatchedIncident => ({ id: id(n), number: n, envId: null, severity, title: `s${String(n)} · http`, startedAt: null, manual: false });

  it('baseline first; later only new critical ones; a warning stays unseen (raised later, it is a card)', () => {
    const first = cardArrivals(null, [w(1), w(2, 'warning')]);
    expect(first.fresh).toEqual([]);
    const second = cardArrivals(first.seen, [w(3, 'warning'), w(1)]);
    expect(second.fresh).toEqual([]);
    const third = cardArrivals(second.seen, [w(3), w(1)]);
    expect(third.fresh).toEqual([w(3)]);
  });

  it('one card: single, several, the open ones counted, none', () => {
    expect(nextShown([], [w(1)], [w(1)])).toEqual([w(1)]);
    const one = [w(1)];
    // the one card stays when its incident leaves the list (it tells the outcome)
    expect(nextShown(one, [], [])).toBe(one);
    expect(nextShown(one, [w(2)], [w(2), w(1)])).toEqual([w(2), w(1)]);
    // the earlier one was taken meanwhile: only the new one
    expect(nextShown(one, [w(2)], [w(2)])).toEqual([w(2)]);
    const two = [w(2), w(1)];
    expect(nextShown(two, [], [w(2), w(1)])).toBe(two);
    expect(nextShown(two, [], [w(1)])).toEqual([w(1)]);
    expect(nextShown(two, [], [])).toEqual([]);
  });

  it('the service of an engine title; none for a manual or free title', () => {
    expect(serviceOf({ title: 'payments-api · http', manual: false })).toBe('payments-api');
    expect(serviceOf({ title: 'a · b · tcp', manual: false })).toBe('a · b');
    expect(serviceOf({ title: 'Платежи не проходят', manual: false })).toBeNull();
    expect(serviceOf({ title: 'x · http', manual: true })).toBeNull();
    expect(serviceOf({ title: ' · http', manual: false })).toBeNull();
  });

  it('who may take it: engineer and above, the environment in scope', () => {
    const envs = [{ id: 'e1' }];
    expect(canTake({ role: 'viewer', unrestrictedScope: true, environments: envs }, 'e1')).toBe(false);
    expect(canTake({ role: 'engineer', unrestrictedScope: false, environments: envs }, 'e1')).toBe(true);
    expect(canTake({ role: 'owner', unrestrictedScope: false, environments: envs }, 'e2')).toBe(false);
    expect(canTake({ role: 'admin', unrestrictedScope: true, environments: [] }, 'e2')).toBe(true);
    expect(canTake({ role: 'superuser', unrestrictedScope: true, environments: envs }, 'e1')).toBe(false);
    expect(canTake(null, 'e1')).toBe(false);
  });

  it('reads the incident by hand; grouped services counted once, the root left out; minutes at least 1', () => {
    const d = readCardDetail({
      status: 'acknowledged', acked_by: OTHER_ID, started_at: STARTED, resolved_at: null, root_service_id: id(1),
      events: [
        { type: 'grouped', data: { serviceId: id(2) } }, { type: 'grouped', data: { service_id: id(2) } },
        { type: 'grouped', data: { serviceId: id(1) } }, { type: 'grouped', data: { serviceId: id(3) } }, { type: 'note', data: {} }, null,
      ],
    });
    expect(d).toEqual({ status: 'acknowledged', ackedBy: OTHER_ID, startedAt: STARTED, resolvedAt: null, grouped: 2, rootCheckId: null, envId: null, groupedInto: null, title: '', manual: false });
    expect(readLastFailure({ points: [{ outcome: 'fail', time: STARTED, status: 503, error: 'HTTP 503' }, { outcome: 'fail', time: 'x', status: 500 }, { outcome: 'ok', time: '2027-01-02T12:00:00.000Z' }] })).toEqual({ error: 'HTTP 503', status: 503 });
    expect(readLastFailure({ points: [{ outcome: 'no_data', time: STARTED }] })).toBeNull();
    expect(() => readLastFailure({})).toThrow();
    expect(readExpectedStatus({ config: { expect: { status: 200 } } })).toBe('200');
    expect(readExpectedStatus({ config: { expect: { status: [200, 204] } } })).toBe('200, 204');
    expect(readExpectedStatus({ config: { expect: { status: '2xx' } } })).toBe('2xx');
    expect(readExpectedStatus({ config: { expect: { status: 'any' } } })).toBeNull();
    expect(readExpectedStatus({ kind: 'tcp', config: {} })).toBeNull();
    expect(isStatusFailure({ error: 'HTTP 503', status: 503 })).toBe(true);
    expect(isStatusFailure({ error: 'timeout 5000 ms', status: 503 })).toBe(false);
    expect(readCardDetail({ status: 'triggered', acked_by: 'x' }).grouped).toBeUndefined();
    expect(() => readCardDetail({ status: 'gone' })).toThrow();
    expect(() => readCardDetail(null)).toThrow();
    expect(readMemberNames([{ user_id: OTHER_ID, name: ' Игорь ' }, { user_id: 'x', name: 'y' }, { user_id: id(5), name: null }])).toEqual(new Map([[OTHER_ID, 'Игорь']]));
    expect(minutesDown(STARTED, '2027-01-02T11:12:10.000Z')).toBe(1);
    expect(minutesDown(STARTED, null)).toBeNull();
    expect(minutesDown('2027-01-02T12:00:00.000Z', STARTED)).toBeNull();
  });
});
