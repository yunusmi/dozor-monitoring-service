/**
 * Desktop notifications of the web panel (M13). Three small pieces, all pure or behind an interface so tests need no browser:
 *  - `DesktopApi`: the browser Notification API (the fake lives in fake.ts);
 *  - `shouldNotify`: THE rule (BUSINESS_LOGIC: only during the person's shift; Q-40: a snooze mutes only non-critical ones);
 *  - `readPrefs`/`writePrefs`: the choice of this person in this browser (nothing secret, no incident data).
 */
export type DesktopPermission = 'default' | 'granted' | 'denied' | 'unsupported';

export interface DesktopApi {
  permission(): DesktopPermission;
  /** Must be called from a user gesture (a click): browsers refuse or ignore it otherwise. */
  request(): Promise<DesktopPermission>;
  show(title: string, body: string): void;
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
    show(title, body) {
      if (!supported() || Notification.permission !== 'granted') return;
      try {
        new Notification(title, { body });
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

const storageKey = (userId: string): string => `dozor.desktop.${userId}`;

export function readPrefs(userId: string, now: number): DesktopPrefs {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(storageKey(userId)) ?? 'null');
    if (typeof raw !== 'object' || raw === null) return DEFAULT_PREFS;
    const r = raw as { enabled?: unknown; snoozedUntil?: unknown };
    const until = typeof r.snoozedUntil === 'number' && Number.isFinite(r.snoozedUntil) && r.snoozedUntil > now ? r.snoozedUntil : null;
    return { enabled: r.enabled === true, snoozedUntil: until };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function writePrefs(userId: string, prefs: DesktopPrefs): void {
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(prefs));
  } catch {
    // storage full or blocked: the choice lasts until the page is closed
  }
}
