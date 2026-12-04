import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { queryKey } from '../api/keys';
import { isAbort, isApiError } from '../api/errors';
import { useApi, useSession } from '../services';
import { counterTitle, MAX_SEPARATE_ALERTS, newArrivals, readTriggeredPage, tabIconUrl, WATCH_LIMIT, type IconColors, type WatchedIncident } from './alerts';
import { createBrowserDesktopApi, parsePrefs, parseShift, readRawPrefs, shouldNotify, subscribePrefs, type DesktopApi } from './desktop';
import { shellMessages } from './shell-messages';

/** Fallback when no live event arrives (the WebSocket invalidates the `incidents` resource, this key included, on incident.* events). */
const WATCH_POLL_MS = 30_000;
const SHIFT_POLL_MS = 60_000;
const BLINK_MS = 1000;
/** Demo mode has no API. */
const DEMO = import.meta.env.DEV && import.meta.env.MODE === 'demo';

/** A shift whose end time has passed is over, whatever the last answer said (checked at the moment of each decision). */
function shiftEnded(until: string | null, now: number): boolean {
  return until !== null && Date.parse(until) <= now;
}

const retryOnce = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

function readColors(): IconColors {
  try {
    const style = getComputedStyle(document.documentElement);
    return { accent: style.getPropertyValue('--color-accent'), quiet: style.getPropertyValue('--color-neutral-400') };
  } catch {
    return { accent: '', quiet: '' };
  }
}

function reducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** "(N) <page title>" for as long as `count` > 0, whoever sets the title later (the route effects do on every navigation). */
function useTitleCounter(count: number): void {
  useEffect(() => {
    if (count <= 0) return undefined;
    const apply = (): void => {
      const want = counterTitle(document.title, count);
      if (document.title !== want) document.title = want;
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.head, { subtree: true, childList: true, characterData: true });
    return () => {
      observer.disconnect();
      document.title = counterTitle(document.title, 0);
    };
  }, [count]);
}

/** The M13 blinking tab icon while there is something to look at; steady (no blinking) for a person who asked for reduced motion. */
function useTabIcon(active: boolean): void {
  useEffect(() => {
    if (!active) return undefined;
    const colors = readColors();
    const alert = tabIconUrl(true, colors);
    const quiet = tabIconUrl(false, colors);
    const link = document.createElement('link');
    link.rel = 'icon';
    link.type = 'image/svg+xml';
    link.dataset['dozorAlert'] = '';
    link.href = alert;
    document.head.appendChild(link);
    let on = true;
    const timer = reducedMotion() ? undefined : setInterval(() => { on = !on; link.href = on ? alert : quiet; }, BLINK_MS);
    return () => {
      if (timer !== undefined) clearInterval(timer);
      link.remove();
    };
  }, [active]);
}

/**
 * M13 desktop alerts of the web panel: incident events reach `shouldNotify`, and what passes becomes a system notification, the
 * "(N)" counter in the tab title and the blinking tab icon. Deny by default: nothing is read and nothing is shown unless the switch of
 * the profile is on, the browser permission is granted and the person is on shift; a shift that cannot be read counts as off shift.
 * Renders nothing.
 */
export function DesktopAlerts({ desktop }: { desktop?: DesktopApi }) {
  const api = useApi();
  const router = useRouter();
  const t = shellMessages.useT();
  const { snapshot, company } = useSession();
  const userId = snapshot.user.id;
  const orgId = company?.id ?? '';
  const browser = useMemo(() => desktop ?? createBrowserDesktopApi(), [desktop]);

  const raw = useSyncExternalStore(subscribePrefs, () => readRawPrefs(userId), () => null);
  // the end of a snooze is checked by shouldNotify at the moment of each decision (now), not here
  const prefs = useMemo(() => parsePrefs(raw, Number.NEGATIVE_INFINITY), [raw]);
  const permission = browser.permission();
  const listening = !DEMO && orgId !== '' && prefs.enabled && permission === 'granted';

  // Only answers read AFTER listening started count: a cached answer from an earlier period (the switch was off, the person was off
  // shift) must neither say "on shift" nor become the baseline, or everything opened in the gap would be announced at once.
  // Set during render so that the very render that starts listening already ignores the cache. staleTime 0: a restart always reads again.
  const listeningSince = useRef<number | null>(null);
  if (!listening) listeningSince.current = null;
  else listeningSince.current ??= Date.now();
  const shift = useQuery({
    queryKey: queryKey({ orgId, envId: null }, 'oncall', 'me-shift'),
    queryFn: ({ signal }) => api.request({ path: '/me/shift', signal, parse: parseShift }),
    enabled: listening,
    staleTime: 0,
    refetchInterval: SHIFT_POLL_MS,
    // a shift that ends while the tab is hidden must be seen as ended: the poll runs in a hidden tab too
    refetchIntervalInBackground: true,
    retry: retryOnce,
  });
  // an error, also after a good answer (the data of before is kept by the query), is OFF shift: fails closed
  const shiftUntil = shift.data?.until ?? null;
  const onShift = listening && listeningSince.current !== null && shift.status === 'success' && shift.dataUpdatedAt >= listeningSince.current && shift.data.onShift && !shiftEnded(shiftUntil, Date.now());
  const onShiftSince = useRef<number | null>(null);
  if (!onShift) onShiftSince.current = null;
  else onShiftSince.current ??= Date.now();

  const watch = useQuery({
    queryKey: queryKey({ orgId, envId: null }, 'incidents', 'watch'),
    queryFn: ({ signal }) => api.request({ path: '/incidents', query: { status: 'triggered', limit: WATCH_LIMIT }, signal, parse: readTriggeredPage }),
    enabled: onShift,
    staleTime: 0,
    refetchInterval: WATCH_POLL_MS,
    // the fallback poll must also run in a hidden tab: that is where an alert matters most
    refetchIntervalInBackground: true,
    retry: retryOnce,
  });

  const decide = (incident: WatchedIncident): boolean =>
    shouldNotify({ enabled: prefs.enabled, permission: browser.permission(), onShift: onShift && !shiftEnded(shiftUntil, Date.now()), severity: incident.severity, snoozedUntil: prefs.snoozedUntil, now: Date.now() });

  // What was seen in THIS listening period (person, company). Off shift, the switch off, another company: start over with a baseline.
  const seen = useRef<{ scope: string; ids: Set<string> } | null>(null);
  const scope = `${userId}:${orgId}`;
  const data = onShift && onShiftSince.current !== null && watch.status === 'success' && watch.dataUpdatedAt >= onShiftSince.current ? watch.data : undefined;
  const latest = useRef({ decide, t, environments: company?.environments ?? [], router, browser });
  latest.current = { decide, t, environments: company?.environments ?? [], router, browser };

  useEffect(() => {
    if (!onShift) { seen.current = null; return; }
    if (data === undefined) return;
    const before = seen.current !== null && seen.current.scope === scope ? seen.current.ids : null;
    const { seen: ids, fresh } = newArrivals(before, data);
    seen.current = { scope, ids };
    const { decide: pass, t: tr, environments, router: r, browser: show } = latest.current;
    const due = fresh.filter(pass);
    if (due.length === 0) return;
    const icon = tabIconUrl(true, readColors());
    const open = (to: string) => () => { window.focus(); void r.navigate({ to }); };
    if (due.length > MAX_SEPARATE_ALERTS) {
      show.show(tr('alertMany', { count: due.length }), tr('alertManyBody'), { tag: 'dozor-incidents', icon, onClick: open('/incidents') });
      return;
    }
    for (const incident of due) {
      const env = environments.find((e) => e.id === incident.envId)?.key;
      const title = incident.severity === 'critical' ? tr('alertCritical', { title: incident.title }) : tr('alertWarning', { title: incident.title });
      const body = env === undefined ? tr('alertBodyNoEnv', { number: incident.number }) : tr('alertBody', { number: incident.number, env });
      show.show(title, body, { tag: `dozor-incident-${incident.id}`, icon, onClick: open(`/incidents/${encodeURIComponent(incident.id)}`) });
    }
  }, [data, onShift, scope]);

  // Re-render when a snooze ends, so that the counter takes the muted warnings back in.
  const [, tick] = useState(0);
  useEffect(() => {
    const until = prefs.snoozedUntil;
    if (until === null || !onShift) return undefined;
    const wait = until - Date.now();
    if (wait <= 0) return undefined;
    const timer = setTimeout(() => { tick((n) => n + 1); }, Math.min(wait + 50, 2 ** 31 - 1));
    return () => { clearTimeout(timer); };
  }, [prefs.snoozedUntil, onShift]);

  // Re-render when the shift ends by the clock (its `until` passed), even before the next answer of the server.
  useEffect(() => {
    if (!onShift || shiftUntil === null) return undefined;
    const wait = Date.parse(shiftUntil) - Date.now();
    if (!(wait > 0)) return undefined;
    const timer = setTimeout(() => { tick((n) => n + 1); }, Math.min(wait + 50, 2 ** 31 - 1));
    return () => { clearTimeout(timer); };
  }, [onShift, shiftUntil]);

  const count = data === undefined ? 0 : data.filter(decide).length;
  useTitleCounter(count);
  useTabIcon(count > 0);
  return null;
}
