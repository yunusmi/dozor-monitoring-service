// In-memory source for tests and demo mode (`vite --mode demo`). Loaded only through a dynamic import() from the pages; never in a production build.
import { createChannelBodyIsValid, parseDigest, parseRules, parseTemplate, updateChannelBodyIsValid, type RulesRecord } from './contract';
import {
  parseDeliveryStatsView,
  parseTestAllOutcome,
  toChannelView,
  type AlertingSource,
  type ChannelView,
  type IntegrationsRecord,
  type RouteEntry,
  type SecretOption,
} from './source';

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Channels as the API sends them (contract shape); the views are read through the same parser as the HTTP answers. */
type RawChannel = { id: string; name: string; type: string; enabled: boolean; config: Record<string, unknown> };
const RAW_CHANNELS: readonly RawChannel[] = [
  { id: uuid(1), name: 'Telegram alerts', type: 'telegram', enabled: true, config: { chat_id: '-100200300', topic_id: 4, bot_token: { secret: 'tg-bot' } } },
  { id: uuid(2), name: 'Telegram critical', type: 'telegram', enabled: true, config: { chat_id: '-100200300', topic_id: 7 } },
  { id: uuid(3), name: 'Push', type: 'push', enabled: true, config: {} },
  { id: uuid(4), name: 'Email', type: 'email', enabled: true, config: { addresses: ['ops@example.test'] } },
  { id: uuid(5), name: 'Webhook', type: 'webhook', enabled: false, config: { url: 'https://hooks.example.test/dozor?token=FAKE', hmac_secret: { secret: 'hook-hmac' } } },
];

export const FAKE_CHANNELS: readonly ChannelView[] = RAW_CHANNELS.map(toChannelView);

export const FAKE_SECRETS: readonly SecretOption[] = [
  { name: 'hook-hmac', type: 'password' },
  { name: 'tg-bot', type: 'token' },
];

/** The sentence of the API for a test through the shared bot (apps/api channel-test.ts TEST_ERRORS.sharedBot). */
const SHARED_BOT_ERROR = 'a test through the shared Dozor bot waits until the chat is confirmed as the company own';

export function fakeRules(): RulesRecord {
  const rules = parseRules({
    defaults: {
      flap_n: 2,
      flap_m: 3,
      min_locations: 2,
      cooldown_warning_min: 15,
      cooldown_critical_min: 5,
      orphan_close_days: 7,
      max_open_days: null,
      thresholds: {
        node: { disk: { warning: 80, critical: 95 }, memory: { warning: 85, critical: 95 }, cpu: { warning: 90, critical: null } },
        ssl: { ssl_days: { warning: 14, critical: 3 } },
        rabbitmq: { queue: { warning: 1000, critical: 10000 } },
        http: { p95: { warning: 2000, critical: 5000 }, errors_5xx: { warning: 2, critical: 10 } },
        kafka: { lag: { warning: 5000, critical: 50000 } },
      },
    },
    overrides: [],
  });
  if (rules === null) throw new Error('fake: the rules do not match the contract');
  return rules;
}

const DEFAULT_TEMPLATE = '{{env.name}}: {{service.name}}: {{check.title}} - {{check.error}}\nSince {{incident.started_at | time}}. On call: {{oncall.telegram}}';

export interface FakeOptions {
  /** Milliseconds of delay of every answer (demo: a little, so loading states are seen). */
  readonly delayMs?: number;
  /** Offer `deleteChannel` (on by default, as the API has DELETE since T-345); off models a source without it. */
  readonly withDelete?: boolean;
}

/** Counters as the API sends them (contract shape), read through the same parser as the HTTP answer. */
function fakeStats(channelIds: readonly string[]) {
  const counts = (i: number) => ({ queued: i === 0 ? 1 : 0, expired: i === 1 ? 2 : 0, errors: i === 4 ? 1 : 0 });
  const channels = channelIds.map((id, i) => ({ channel_id: id, ...counts(i) }));
  const totals = channels.reduce((t, c) => ({ queued: t.queued + c.queued, expired: t.expired + c.expired, errors: t.errors + c.errors }), { queued: 0, expired: 0, errors: 0 });
  return parseDeliveryStatsView({ window_hours: 24, since: '2026-12-02T09:00:00Z', truncated: false, totals, channels });
}

export function createFakeAlertingSource(options: FakeOptions = {}): AlertingSource {
  let rules = fakeRules();
  let routes: RouteEntry[] = [
    { event: 'warning', channelId: uuid(1) },
    { event: 'critical', channelId: uuid(1) },
    { event: 'critical', channelId: uuid(2) },
    { event: 'critical', channelId: uuid(3) },
    { event: 'escalation', channelId: uuid(2) },
    { event: 'escalation', channelId: uuid(3) },
    { event: 'escalation', channelId: uuid(4) },
    { event: 'recovery', channelId: uuid(1) },
  ];
  let digest = parseDigest({ enabled: true, time: '09:00', timezone: 'Europe/Moscow', sections: ['services', 'infrastructure', 'ssl', 'alerts'] });
  const templates = new Map<string, string>();
  let integrations: IntegrationsRecord = {
    items: [
      { id: 'prometheus', enabled: true },
      { id: 'grafana', enabled: true },
      { id: 'opentelemetry', enabled: false },
      { id: 'github', enabled: false },
    ],
    alertHistoryDays: 30,
  };
  const later = async <T>(value: T): Promise<T> => {
    if (options.delayMs !== undefined && options.delayMs > 0) await new Promise((r) => setTimeout(r, options.delayMs));
    return structuredClone(value);
  };
  const key = (event: string, channel: string): string => `${event}/${channel}`;
  let channels: RawChannel[] = structuredClone([...RAW_CHANNELS]);
  let nextId = 100;
  const notFound = (): Error => new Error('fake: no such channel');
  const testOf = (id: string): { ok: boolean; error: string | null } => {
    const row = channels.find((c) => c.id === id);
    const shared = row?.type === 'telegram' && row.config['bot_token'] === undefined;
    return shared ? { ok: false, error: SHARED_BOT_ERROR } : { ok: true, error: null };
  };
  const deleteChannel = async (id: string): Promise<void> => {
    if (!channels.some((c) => c.id === id)) throw notFound();
    channels = channels.filter((c) => c.id !== id);
    routes = routes.filter((r) => r.channelId !== id);
    await later(null);
  };
  return {
    getRules: () => later(rules),
    putRules: async (body) => {
      const next = parseRules(body);
      if (next === null) throw new TypeError('fake: the body does not match the contract');
      rules = next;
      return later(rules);
    },
    listChannels: () => later(channels.map(toChannelView)),
    createChannel: async (body) => {
      if (!createChannelBodyIsValid(body)) throw new TypeError('fake: the channel does not match the contract');
      const row: RawChannel = { id: uuid(nextId++), name: body.name, type: body.type, enabled: body.enabled, config: structuredClone({ ...body.config }) };
      channels.push(row);
      return later(toChannelView(row));
    },
    updateChannel: async (id, body) => {
      if (!updateChannelBodyIsValid(body)) throw new TypeError('fake: the change does not match the contract');
      const row = channels.find((c) => c.id === id);
      if (row === undefined) throw notFound();
      if (row.type !== body.type) throw new TypeError('fake: the type of a channel cannot change');
      if (body.name !== undefined) row.name = body.name;
      if (body.enabled !== undefined) row.enabled = body.enabled;
      if (body.config !== undefined) row.config = structuredClone({ ...body.config });
      return later(toChannelView(row));
    },
    ...(options.withDelete === false ? {} : { deleteChannel }),
    testChannel: (id) => later(testOf(id)),
    testAllChannels: () => {
      const enabled = channels.filter((c) => c.enabled);
      return later(parseTestAllOutcome({ results: enabled.map((c) => ({ channel_id: c.id, ...testOf(c.id) })), not_tested: 0 }));
    },
    getDeliveryStats: async () => {
      const stats = fakeStats(channels.map((c) => c.id));
      await later(null);
      return stats;
    },
    listSecretOptions: () => later(FAKE_SECRETS),
    getRoutes: () => later(routes),
    putRoutes: async (next) => {
      routes = [...next];
      return later(routes);
    },
    getDigest: () => later(digest ?? (() => { throw new Error('fake: digest'); })()),
    putDigest: async (next) => {
      const parsed = parseDigest(next);
      if (parsed === null) throw new TypeError('fake: the digest does not match the contract');
      digest = parsed;
      return later(parsed);
    },
    getTemplate: (event, channel) => {
      const parsed = parseTemplate({ event, channel, body: templates.get(key(event, channel)) ?? DEFAULT_TEMPLATE, updated_at: null });
      if (parsed === null) throw new TypeError('fake: the template does not match the contract');
      return later(parsed);
    },
    putTemplate: (event, channel, body) => {
      templates.set(key(event, channel), body);
      const parsed = parseTemplate({ event, channel, body, updated_at: '2026-12-03T00:00:00Z' });
      if (parsed === null) throw new TypeError('fake: the template does not match the contract');
      return later(parsed);
    },
    getIntegrations: () => later(integrations),
    putIntegrations: async (next) => {
      integrations = next;
      return later(integrations);
    },
  };
}
