import type { DesktopApi, DesktopPermission } from '../../app/public';
import type { PersonalRule, PersonalRules, ProfileMe, ProfilePatch, ProfileSource, PushDevice, RulesWrite, ShiftState } from './source';

export const SAMPLE_ME: ProfileMe = { id: 'u-fake-1', email: 'you@padelapp.example', name: 'Анна Демо', locale: 'ru', timezone: 'Europe/Moscow', mfaEnabled: true };

export const SAMPLE_RULES: readonly PersonalRule[] = [
  { severity: 'critical', steps: [{ channel: 'push', delaySeconds: 0 }, { channel: 'telegram', delaySeconds: 120 }, { channel: 'email', delaySeconds: 600 }], quietHours: null, onlyOnShift: false },
  { severity: 'warning', steps: [{ channel: 'push', delaySeconds: 0 }, { channel: 'email', delaySeconds: 900 }], quietHours: { from: '23:00', to: '07:00' }, onlyOnShift: true },
];

export const SAMPLE_DEVICES: readonly PushDevice[] = [
  { id: '0193b3a0-0000-7000-8000-0000000000d1', platform: 'ios', criticalAllowed: true, lastSeenAt: Date.parse('2026-12-21T09:30:00Z') },
  { id: '0193b3a0-0000-7000-8000-0000000000d2', platform: 'android', criticalAllowed: false, lastSeenAt: null },
];

export interface FakeProfile extends ProfileSource {
  readonly calls: string[];
  /** How many times the pairing code was handed out. */
  pairings(): number;
  /** Every PUT of the rules, as sent. */
  readonly savedRules: RulesWrite[];
  /** Telegram links handed out. */
  telegramLinks(): number;
  devices(): readonly PushDevice[];
}

export interface FakeOptions {
  delayMs?: number;
  /** An error for the named action ("me", "update", "rules", "saveRules", "pairing", "shift", "devices", "removeDevice", "telegram"); null = work. */
  fail?: (action: string) => Error | null;
  shift?: ShiftState;
  rules?: readonly PersonalRule[];
  /** The M5 recovery switch as the server reports it; null = a server that does not know it (default true). */
  recovery?: boolean | null;
  /** Rules the client could not read (default 0). */
  unreadable?: number;
  devices?: readonly PushDevice[];
  /** `expires_at` of the Telegram link as absolute epoch ms (default: 10 minutes after the call). */
  telegramExpiresAt?: () => number | null;
  /** `expires_at` of the pairing answer as absolute epoch ms: a function of the clock at the call; absent = the answer has none. */
  pairingExpiresAt?: () => number | null;
}

/** Stand-in for the missing API (tests, demo mode). */
export function createFakeProfileSource(initial: ProfileMe = SAMPLE_ME, options: FakeOptions = {}): FakeProfile {
  let me = initial;
  let issued = 0;
  let links = 0;
  let rules: PersonalRules = { rules: options.rules ?? SAMPLE_RULES, recovery: options.recovery === undefined ? true : options.recovery, unreadable: options.unreadable ?? 0 };
  let devices: readonly PushDevice[] = options.devices ?? SAMPLE_DEVICES;
  const savedRules: RulesWrite[] = [];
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
    savedRules,
    telegramLinks: () => links,
    devices: () => devices,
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
      return rules;
    },
    async saveRules(write: RulesWrite) {
      await enter('saveRules');
      savedRules.push(write);
      rules = { rules: write.rules, recovery: rules.recovery === null ? null : (write.recovery ?? rules.recovery), unreadable: 0 };
      return rules;
    },
    async loadDevices() {
      await enter('devices');
      return devices;
    },
    async removeDevice(id: string) {
      await enter('removeDevice');
      devices = devices.filter((d) => d.id !== id);
    },
    async createTelegramLink() {
      await enter('telegram');
      links += 1;
      const at = options.telegramExpiresAt === undefined ? Date.now() + 10 * 60_000 : options.telegramExpiresAt();
      return { url: `https://t.me/dozor_demo_bot?start=FAKELINK${String(links).padStart(4, '0')}`, expiresAt: at };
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
