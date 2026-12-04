/**
 * Desktop notifications of the web panel (M13). Small pieces, all pure or behind an interface so tests need no browser:
 *  - `DesktopApi`: the browser Notification API (the fake lives in features/profile/fake.ts);
 *  - `shouldNotify`: THE rule (BUSINESS_LOGIC: only during the person's shift; Q-40: a snooze mutes only non-critical ones);
 *  - `readPrefs`/`writePrefs`/`subscribePrefs`: the choice of this person in this browser (nothing secret, no incident data);
 *  - `parseShift`: "am I on shift now" (`GET /me/shift`, ASSUMED: see features/profile/source.ts), failing closed.
 * The switch lives in the profile (features/profile/DesktopCard.tsx); the shell (DesktopAlerts.tsx) feeds incident events through
 * `shouldNotify`. Both use this one module through app/public.
 */
export type DesktopPermission = 'default' | 'granted' | 'denied' | 'unsupported';

export interface DesktopShowOptions {
  /** Notifications with the same tag replace each other (one per incident, also across the tabs of the panel). */
  readonly tag?: string;
  readonly icon?: string;
  readonly onClick?: () => void;
}

export interface DesktopApi {
  permission(): DesktopPermission;
  /** Must be called from a user gesture (a click): browsers refuse or ignore it otherwise. */
  request(): Promise<DesktopPermission>;
  show(title: string, body: string, options?: DesktopShowOptions): void;
}

export function createBrowserDesktopApi(): DesktopApi {
  const supported = (): boolean => typeof Notification !== 'undefined';
  const current = (): DesktopPermission => {
    if (!supported()) return 'unsupported';
    const p = Notification.permission;
    return p === 'granted' || p === 'denied' ? p : 'default';
  };
  return {
    permission: current,
    async request() {
      if (!supported()) return 'unsupported';
      try {
        // callback style (old Safari) or promise style: either way the permission is read again below
        await new Promise<void>((resolve) => {
          const maybe: unknown = Notification.requestPermission(() => { resolve(); });
          if (maybe instanceof Promise) void maybe.then(() => { resolve(); }, () => { resolve(); });
        });
      } catch {
        // an old Safari throws on the promise form; the permission is read again below
      }
      return current();
    },
    show(title, body, options) {
      if (!supported() || Notification.permission !== 'granted') return;
      try {
        const n = new Notification(title, { body, ...(options?.tag === undefined ? {} : { tag: options.tag }), ...(options?.icon === undefined ? {} : { icon: options.icon }) });
        const onClick = options?.onClick;
        if (onClick !== undefined) n.onclick = () => { onClick(); n.close(); };
      } catch {
        // Android Chrome allows only ServiceWorker notifications: nothing to do from a page
      }
    },
  };
}

export type AlertSeverity = 'warning' | 'critical';

export interface DesktopDecisionInput {
  readonly enabled: boolean;
  readonly permission: DesktopPermission;
  readonly onShift: boolean;
  readonly severity: AlertSeverity;
  /** ms since epoch; null = not snoozed. */
  readonly snoozedUntil: number | null;
  readonly now: number;
}

/** Deny by default: every condition must hold. A snooze never mutes a critical alert (Q-40). */
export function shouldNotify(i: DesktopDecisionInput): boolean {
  if (!i.enabled || i.permission !== 'granted' || !i.onShift) return false;
  if (i.severity === 'critical') return true;
  return i.snoozedUntil === null || i.now >= i.snoozedUntil;
}

export interface DesktopPrefs {
  readonly enabled: boolean;
  readonly snoozedUntil: number | null;
}

export const DEFAULT_PREFS: DesktopPrefs = { enabled: false, snoozedUntil: null };
export const SNOOZE_CHOICES_MIN = [60, 240, 480] as const;

const STORAGE_PREFIX = 'dozor.desktop.';
const storageKey = (userId: string): string => `${STORAGE_PREFIX}${userId}`;

/** The stored text as it is (a stable value for useSyncExternalStore); null when there is none or storage is blocked. */
export function readRawPrefs(userId: string): string | null {
  try {
    return localStorage.getItem(storageKey(userId));
  } catch {
    return null;
  }
}

/** Anything unreadable is the default (off). A snooze that has ended reads as none. */
export function parsePrefs(raw: string | null, now: number): DesktopPrefs {
  try {
    const value: unknown = JSON.parse(raw ?? 'null');
    if (typeof value !== 'object' || value === null) return DEFAULT_PREFS;
    const r = value as { enabled?: unknown; snoozedUntil?: unknown };
    const until = typeof r.snoozedUntil === 'number' && Number.isFinite(r.snoozedUntil) && r.snoozedUntil > now ? r.snoozedUntil : null;
    return { enabled: r.enabled === true, snoozedUntil: until };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function readPrefs(userId: string, now: number): DesktopPrefs {
  return parsePrefs(readRawPrefs(userId), now);
}

const listeners = new Set<() => void>();

export function writePrefs(userId: string, prefs: DesktopPrefs): void {
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(prefs));
  } catch {
    // storage full or blocked: the choice lasts until the page is closed
  }
  for (const listener of [...listeners]) listener();
}

/** Calls `listener` when the choice changes in this tab (writePrefs) or in another one (the `storage` event). */
export function subscribePrefs(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key.startsWith(STORAGE_PREFIX)) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export interface ShiftState {
  readonly onShift: boolean;
  /** ISO time the shift ends, when known. */
  readonly until: string | null;
}

/** Fails closed: anything but a clear `on_shift: true` is "not on shift". */
export function parseShift(raw: unknown): ShiftState {
  if (typeof raw !== 'object' || raw === null) return { onShift: false, until: null };
  const r = raw as { on_shift?: unknown; until?: unknown };
  const until = typeof r.until === 'string' && !Number.isNaN(Date.parse(r.until)) ? r.until : null;
  return { onShift: r.on_shift === true, until: r.on_shift === true ? until : null };
}
