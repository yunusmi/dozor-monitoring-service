// In-memory source for tests and demo mode (`vite --mode demo`). Loaded only through a dynamic import() from the pages; never in a production build.
import { parseDigest, parseRules, parseTemplate, type RulesRecord } from './contract';
import type { AlertingSource, ChannelView, IntegrationsRecord, RouteEntry } from './source';

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const FAKE_CHANNELS: readonly ChannelView[] = [
  { id: uuid(1), name: 'Telegram alerts', type: 'telegram', enabled: true, detail: '-100200300' },
  { id: uuid(2), name: 'Telegram critical', type: 'telegram', enabled: true, detail: '-100200300' },
  { id: uuid(3), name: 'Push', type: 'push', enabled: true, detail: '' },
  { id: uuid(4), name: 'Email', type: 'email', enabled: true, detail: 'ops@example.test' },
  { id: uuid(5), name: 'Webhook', type: 'webhook', enabled: false, detail: 'hooks.example.test' },
];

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
  return {
    getRules: () => later(rules),
    putRules: async (body) => {
      const next = parseRules(body);
      if (next === null) throw new TypeError('fake: the body does not match the contract');
      rules = next;
      return later(rules);
    },
    listChannels: () => later(FAKE_CHANNELS),
    testChannel: () => later({ ok: true }),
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
