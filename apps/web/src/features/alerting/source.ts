import type { useApi } from '../../app/public';
import {
  parseChannel,
  parseDigest,
  parseRoutes,
  parseRules,
  parseTemplate,
  type DigestRecord,
  type RuleSet,
  type RulesRecord,
  type TemplateRecord,
} from './contract';

/**
 * API of G2, G3, G4 and N5 = `packages/contracts/src/{alerting,channels,routes,digest,templates}`; paths are relative to the api base.
 * No server exists yet. ASSUMED, not in the contract, one place to change when the backend decides:
 *
 *   1. `GET /channels` answers an array of Channel (the contract's `list(Channel, 500)`), not an envelope.
 *   2. A webhook URL may carry a token in its path or query: the screen shows only its host. A secret is never shown (SecretRef only).
 *   3. `POST /channels/{id}/test` answers 200 `{ok, error?}`; `ok: false` is a failed delivery, not a failed request. Not idempotent by
 *      design, but the client API wants a key on a POST: a fresh one per click.
 *   4. Integrations (G4 has no contract): `GET|PUT /integrations` with `{items: [{id, enabled}], alert_history_days}`. `id` is one of
 *      prometheus | grafana | opentelemetry | github; an id this client does not know is kept and sent back as it came.
 *   5. Thresholds (Q-25 is open): which check kind carries which metric is `METRICS` of rules.ts. The HTTP check reports latency in
 *      MILLISECONDS, so p95 is shown and saved in ms; it has no share of 5xx, so `errors_5xx` is marked in the screen as a Prometheus
 *      metric pending Q-25 (it is stored under kind `http` meanwhile). Per-environment overrides are not edited here (they are sent back
 *      unchanged); G4 sends the user to features/environments. Check kinds of a NEWER server are not sent back (the strict request would
 *      refuse the whole document); the screen says how many were left out. Event rows this client does not know, and rows of channels it
 *      does not list, ARE sent back as read. A level may be null; a saved `{warning: null, critical: 5}` stays valid until it is edited.
 *   5a. Q-08 (assumption): a missing critical level is allowed for CPU and for a metric that has none saved (`criticalOptional`).
 *   6. "Reliable delivery" has no setting in the contract: its numbers are shown from core (SPEC_OUTBOX_POLICY), read-only.
 *   7. A PUT is idempotent (replaces the whole document), so it carries no Idempotency-Key.
 *   8. Roles follow the endpoints: rules - engineer; routes, digest, templates, channels - admin (provisional, Q-54). The server decides again.
 */
export interface ChannelView {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly enabled: boolean;
  /** One short line for the list: chat id, the e-mail addresses, or the host of a webhook. Never a secret, never a full URL. */
  readonly detail: string;
}

export interface RouteEntry {
  readonly event: string;
  readonly channelId: string;
}

export interface IntegrationItem {
  readonly id: string;
  readonly enabled: boolean;
}
export interface IntegrationsRecord {
  readonly items: readonly IntegrationItem[];
  readonly alertHistoryDays: number;
}

export interface DigestInput {
  readonly enabled: boolean;
  readonly time: string;
  readonly timezone: string;
  readonly sections: readonly string[];
}

export interface AlertingSource {
  getRules(signal: AbortSignal): Promise<RulesRecord>;
  putRules(body: { defaults: RuleSet; overrides: RulesRecord['overrides'] }): Promise<RulesRecord>;
  listChannels(signal: AbortSignal): Promise<readonly ChannelView[]>;
  testChannel(id: string): Promise<{ ok: boolean }>;
  getRoutes(signal: AbortSignal): Promise<readonly RouteEntry[]>;
  putRoutes(routes: readonly RouteEntry[]): Promise<readonly RouteEntry[]>;
  getDigest(signal: AbortSignal): Promise<DigestRecord>;
  putDigest(digest: DigestInput): Promise<DigestRecord>;
  getTemplate(event: string, channel: string, signal: AbortSignal): Promise<TemplateRecord>;
  putTemplate(event: string, channel: string, body: string): Promise<TemplateRecord>;
  getIntegrations(signal: AbortSignal): Promise<IntegrationsRecord>;
  putIntegrations(value: IntegrationsRecord): Promise<IntegrationsRecord>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function need<T>(value: T | null, what: string): T {
  if (value === null) throw new TypeError(`alerting: ${what} does not match the contract`);
  return value;
}

/** Host only: a webhook URL is a secret-bearing string. */
export function hostOf(url: unknown): string {
  if (typeof url !== 'string') return '';
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

export function toChannelView(raw: unknown): ChannelView {
  const row = need(parseChannel(raw), 'a channel') as Record<string, unknown>;
  const id = row['id'];
  const name = row['name'];
  if (typeof id !== 'string' || typeof name !== 'string') throw new TypeError('alerting: a channel without id or name');
  const config = isRecord(row['config']) ? row['config'] : {};
  const type = typeof row['type'] === 'string' ? row['type'] : 'unknown';
  let detail = '';
  if (type === 'telegram') detail = typeof config['chat_id'] === 'string' ? config['chat_id'] : '';
  else if (type === 'email') detail = Array.isArray(config['addresses']) ? config['addresses'].filter((a): a is string => typeof a === 'string').join(', ') : '';
  else if (type === 'webhook') detail = hostOf(config['url']);
  return { id, name, type, enabled: row['enabled'] === true, detail };
}

export function parseChannelList(raw: unknown): ChannelView[] {
  if (!Array.isArray(raw)) throw new TypeError('alerting: the channels answer is not a list');
  return (raw as unknown[]).map(toChannelView);
}

export function parseRouteList(raw: unknown): RouteEntry[] {
  const parsed = need(parseRoutes(raw), 'the routes');
  return parsed.routes.map((r) => ({ event: r.event, channelId: r.channel_id }));
}

export function parseIntegrations(raw: unknown): IntegrationsRecord {
  if (!isRecord(raw) || !Array.isArray(raw['items'])) throw new TypeError('alerting: the integrations answer is malformed');
  const days = raw['alert_history_days'];
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1) throw new TypeError('alerting: alert_history_days is malformed');
  const items = (raw['items'] as unknown[]).map((i): IntegrationItem => {
    if (!isRecord(i) || typeof i['id'] !== 'string' || typeof i['enabled'] !== 'boolean') throw new TypeError('alerting: an integration is malformed');
    return { id: i['id'], enabled: i['enabled'] };
  });
  return { items, alertHistoryDays: days };
}

const enc = encodeURIComponent;

export function createHttpAlertingSource(api: ReturnType<typeof useApi>): AlertingSource {
  const template = (event: string, channel: string): string => `/templates/${enc(event)}/${enc(channel)}`;
  return {
    getRules: (signal) => api.request({ path: '/alert-rules', signal, parse: (r) => need(parseRules(r), 'the alert rules') }),
    putRules: (body) => api.request({ method: 'PUT', path: '/alert-rules', body, parse: (r) => need(parseRules(r), 'the alert rules') }),
    listChannels: (signal) => api.request({ path: '/channels', signal, parse: parseChannelList }),
    testChannel: (id) =>
      api.request({
        method: 'POST',
        path: `/channels/${enc(id)}/test`,
        idempotencyKey: api.newIdempotencyKey(),
        parse: (r) => {
          if (!isRecord(r) || typeof r['ok'] !== 'boolean') throw new TypeError('alerting: the test answer is malformed');
          return { ok: r['ok'] };
        },
      }),
    getRoutes: (signal) => api.request({ path: '/routes', signal, parse: parseRouteList }),
    putRoutes: (routes) => api.request({ method: 'PUT', path: '/routes', body: { routes: routes.map((r) => ({ event: r.event, channel_id: r.channelId })) }, parse: parseRouteList }),
    getDigest: (signal) => api.request({ path: '/digest', signal, parse: (r) => need(parseDigest(r), 'the digest') }),
    putDigest: (digest) => api.request({ method: 'PUT', path: '/digest', body: digest, parse: (r) => need(parseDigest(r), 'the digest') }),
    getTemplate: (event, channel, signal) => api.request({ path: template(event, channel), signal, parse: (r) => need(parseTemplate(r), 'the template') }),
    putTemplate: (event, channel, body) => api.request({ method: 'PUT', path: template(event, channel), body: { body }, parse: (r) => need(parseTemplate(r), 'the template') }),
    getIntegrations: (signal) => api.request({ path: '/integrations', signal, parse: parseIntegrations }),
    putIntegrations: (value) =>
      api.request({ method: 'PUT', path: '/integrations', body: { items: value.items, alert_history_days: value.alertHistoryDays }, parse: parseIntegrations }),
  };
}
