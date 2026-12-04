import type { DesktopApi, DesktopPermission } from '../../app/public';
import type { PersonalRule, ProfileMe, ProfilePatch, ProfileSource, ShiftState } from './source';

export const SAMPLE_ME: ProfileMe = { id: 'u-fake-1', email: 'you@padelapp.example', name: 'Анна Демо', locale: 'ru', timezone: 'Europe/Moscow', mfaEnabled: true };

export const SAMPLE_RULES: readonly PersonalRule[] = [
  { severity: 'critical', steps: [{ channel: 'push', delaySeconds: 0 }, { channel: 'telegram', delaySeconds: 120 }, { channel: 'email', delaySeconds: 600 }], quietHours: null, onlyOnShift: false },
  { severity: 'warning', steps: [{ channel: 'push', delaySeconds: 0 }, { channel: 'email', delaySeconds: 900 }], quietHours: { from: '23:00', to: '07:00' }, onlyOnShift: true },
];

export interface FakeProfile extends ProfileSource {
  readonly calls: string[];
  /** How many times the pairing code was handed out. */
  pairings(): number;
}

export interface FakeOptions {
  delayMs?: number;
  /** An error for the named action ("me", "update", "rules", "pairing", "shift"); null = work. */
  fail?: (action: string) => Error | null;
  shift?: ShiftState;
  rules?: readonly PersonalRule[];
  /** `expires_at` of the pairing answer as epoch ms from now: a function of the clock at the call; absent = the answer has none. */
  pairingExpiresAt?: () => number | null;
}

/** Stand-in for the missing API (tests, demo mode). */
export function createFakeProfileSource(initial: ProfileMe = SAMPLE_ME, options: FakeOptions = {}): FakeProfile {
  let me = initial;
  let issued = 0;
  const calls: string[] = [];
  const enter = async (action: string): Promise<void> => {
    calls.push(action);
    if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
    const failure = options.fail?.(action) ?? null;
    if (failure !== null) throw failure;
  };
  return {
    calls,
    pairings: () => issued,
    async loadMe() {
      await enter('me');
      return me;
    },
    async updateMe(patch: ProfilePatch) {
      await enter('update');
      me = { ...me, ...(patch.name === undefined ? {} : { name: patch.name }), ...(patch.timezone === undefined ? {} : { timezone: patch.timezone }), ...(patch.locale === undefined ? {} : { locale: patch.locale }) };
      return me;
    },
    async loadRules() {
      await enter('rules');
      return options.rules ?? SAMPLE_RULES;
    },
    async createPairing() {
      await enter('pairing');
      issued += 1;
      return { payload: `dozor://pair?code=FAKEPAIR-${String(issued).padStart(4, '0')}-7Hq2`, expiresAt: options.pairingExpiresAt?.() ?? null };
    },
    async loadShift() {
      await enter('shift');
      return options.shift ?? { onShift: true, until: new Date(Date.now() + 5 * 3_600_000).toISOString() };
    },
  };
}

export interface FakeDesktop extends DesktopApi {
  readonly shown: { title: string; body: string }[];
  readonly requests: number;
  /** What the "user" answers in the browser prompt. */
  answer: DesktopPermission;
}

export function createFakeDesktopApi(initial: DesktopPermission = 'default'): FakeDesktop {
  let permission = initial;
  const shown: { title: string; body: string }[] = [];
  const fake = {
    shown,
    requests: 0,
    answer: 'granted' as DesktopPermission,
    permission: () => permission,
    async request() {
      fake.requests += 1;
      if (permission === 'default') permission = fake.answer;
      return Promise.resolve(permission);
    },
    show(title: string, body: string) {
      if (permission === 'granted') shown.push({ title, body });
    },
  };
  return fake;
}
