// Webhook deliveries: a signed JSON POST to the URL of a webhook channel (http.ts keeps it SSRF-safe).
// Signature: HMAC-SHA256 of @dozor/crypto over the canonical string of core (`dozor-webhook-v1` LF timestamp LF delivery id LF body),
// header `X-Dozor-Signature: t=<s>,v1=<hex>`; `X-Dozor-Delivery` is the same for every attempt of a row (receivers drop repeats).
// A channel that names an HMAC secret is signed or not sent at all: the secret is read and checked with webhookSecretProblem BEFORE
// use; a secret that is missing, does not decrypt or is unusable fails the delivery (never sent unsigned) and is logged by its reason.
// Outcomes: 2xx sent; 408, 425, 429, 5xx and network errors retry (Retry-After honoured); a policy refusal, 3xx and other 4xx fail.
import { webhookCanonicalString } from '@dozor/core/notify';
import { DecryptError, decrypt } from '@dozor/crypto/envelope';
import { signWebhook, webhookSecretProblem } from '@dozor/crypto/hmac';
import type { Keyring } from '@dozor/crypto/keyring';
import type { Secret } from '@dozor/crypto/redact';
import type { Logger } from '../../logger.ts';
import type { DeliveryOutcome, MessageHandler, TakenRow } from '../core/consumer.ts';
import { loadChannel, loadIncident } from '../core/load.ts';
import { SCOPE_TIMEOUT_MS, WEBHOOK_TIMEOUT_MS } from '../core/params.ts';
import type { Delivery } from '../core/payload.ts';
import type { Query, TenantRunner } from '../core/rows.ts';
import { type HttpOutcome, postJson, type WebhookHttpSettings } from './http.ts';

export interface WebhookOptions {
  readonly app: TenantRunner;
  readonly logger: Logger;
  readonly http: WebhookHttpSettings;
  /** Decrypts secret values (purpose secret-value). */
  readonly keyring: Keyring;
  /** Time of the signature; the clock of the process (the receiver compares it with its own). */
  readonly now?: () => number;
}

export type SecretRead =
  | { readonly status: 'none' }
  | { readonly status: 'ok'; readonly secret: Secret<string> }
  | { readonly status: 'unusable'; readonly reason: string };

/** The reference of a webhook config: `hmac_secret: { secret: <name> }` (contracts WebhookConfig). */
export function secretName(config: unknown): { readonly name: string | null } | 'malformed' {
  if (typeof config !== 'object' || config === null) return 'malformed';
  const ref: unknown = Reflect.get(config, 'hmac_secret');
  if (ref === undefined || ref === null) return { name: null };
  const name: unknown = typeof ref === 'object' ? Reflect.get(ref, 'secret') : undefined;
  return typeof name === 'string' && name.length > 0 && name.length <= 200 ? { name } : 'malformed';
}

/** The value of the secret for the environment (its own value, else the common one), checked before use. */
export async function readWebhookSecret(query: Query, keyring: Keyring, orgId: string, name: string, envId: string | null): Promise<SecretRead> {
  const rows = await query(
    `SELECT s.id AS secret_id, v.env_id, v.value_enc FROM secrets s JOIN secret_values v ON v.org_id = s.org_id AND v.secret_id = s.id
      WHERE s.org_id = $1 AND s.name = $2 AND (v.env_id IS NULL OR v.env_id = $3::uuid)
      ORDER BY v.env_id IS NULL LIMIT 1`,
    [orgId, name, envId],
  );
  const row = rows[0];
  if (row === undefined) return { status: 'unusable', reason: 'secret_missing' };
  const value = row['value_enc'];
  if (!(value instanceof Uint8Array)) return { status: 'unusable', reason: 'secret_unreadable' };
  let secret: Secret<string>;
  try {
    const envId = row['env_id'];
    secret = decrypt(
      keyring,
      { purpose: 'secret-value', orgId, secretId: String(row['secret_id']), environmentId: typeof envId === 'string' ? envId : null },
      value,
    );
  } catch (error) {
    if (error instanceof DecryptError) return { status: 'unusable', reason: 'secret_decrypt_failed' };
    throw error;
  }
  const problem = webhookSecretProblem(secret.expose());
  return problem === null ? { status: 'ok', secret } : { status: 'unusable', reason: `secret_${problem}` };
}

/** What the answer means for the outbox. */
export function webhookOutcome(result: HttpOutcome): Exclude<DeliveryOutcome, { kind: 'cancelled' | 'unknown' }> {
  if (result.kind === 'refused') return { kind: 'failed', reason: `webhook.${result.reason}` };
  if (result.kind === 'network') return { kind: 'retry', reason: `webhook.${result.reason}` };
  const { status } = result;
  if (status >= 200 && status < 300) return { kind: 'sent' };
  const reason = `webhook.status_${status}`;
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return result.retryAfterMs === null ? { kind: 'retry', reason } : { kind: 'retry', reason, retryAfterMs: result.retryAfterMs };
  }
  return { kind: 'failed', reason };
}

interface Prepared {
  readonly url: string;
  readonly body: string;
  readonly secret: Secret<string> | null;
}

export class WebhookSender implements MessageHandler {
  readonly #o: WebhookOptions;

  constructor(options: WebhookOptions) {
    // one request is bounded well inside the take of its row (the consumer also aborts the handler before the take lapses)
    const { timeoutMs } = options.http;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > WEBHOOK_TIMEOUT_MS) {
      throw new RangeError(`http.timeoutMs must be between 1 and ${WEBHOOK_TIMEOUT_MS} ms`);
    }
    this.#o = options;
  }

  async handle(row: TakenRow, signal: AbortSignal): Promise<DeliveryOutcome> {
    const { message } = row;
    if (message.kind !== 'delivery' || message.payload.channel !== 'webhook') return { kind: 'failed', reason: 'not_a_webhook' };
    const delivery = message.payload;
    const where = { orgId: row.orgId, outboxId: row.id };
    const deliveryId = `dozor-${row.id}`;
    const prepared = await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) => this.#prepare(query, row, delivery, deliveryId));
    if ('cancel' in prepared) return { kind: 'cancelled', reason: prepared.cancel };
    if ('fail' in prepared) {
      this.#o.logger.error('notifier.webhook_secret_unusable', new Error('webhook secret unusable'), { ...where, reason: prepared.fail });
      return { kind: 'failed', reason: prepared.fail };
    }
    const timestampSec = Math.floor((this.#o.now ?? Date.now)() / 1000);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'Dozor-Webhook/1',
      'x-dozor-delivery': deliveryId,
      'x-dozor-event': delivery.event,
    };
    if (prepared.secret !== null) {
      const canonical = webhookCanonicalString({ timestampSec, deliveryId, body: prepared.body });
      if (!canonical.ok) return { kind: 'failed', reason: `webhook.${canonical.reason}` };
      headers['x-dozor-signature'] = signWebhook(canonical.canonical, [prepared.secret]);
    }
    return webhookOutcome(await postJson(this.#o.http, prepared.url, headers, prepared.body, signal));
  }

  async #prepare(query: Query, row: TakenRow, delivery: Delivery, deliveryId: string): Promise<Prepared | { cancel: string } | { fail: string }> {
    const { target, subject } = delivery;
    if (target.type !== 'channel') return { fail: 'webhook.not_a_channel' };
    const channel = await loadChannel(query, row.orgId, target.channelId);
    if (channel === null || !channel.enabled || channel.type !== 'webhook') return { cancel: 'channel_gone' };
    const url: unknown = typeof channel.config === 'object' && channel.config !== null ? Reflect.get(channel.config, 'url') : undefined;
    if (typeof url !== 'string') return { fail: 'webhook.config_malformed' };
    const ref = secretName(channel.config);
    if (ref === 'malformed') return { fail: 'webhook.config_malformed' };
    const { name } = ref;
    let secret: Secret<string> | null = null;
    if (name !== null) {
      const read = await readWebhookSecret(query, this.#o.keyring, row.orgId, name, subject.envId);
      if (read.status !== 'ok') return { fail: read.status === 'unusable' ? read.reason : 'secret_missing' };
      secret = read.secret;
    }
    const base = { v: 1, delivery_id: deliveryId, event: delivery.event, sent_at: new Date(row.nowMs).toISOString() };
    let body: string;
    if (subject.type === 'incident') {
      const incident = await loadIncident(query, row.orgId, subject.incidentId);
      if (incident === null) return { cancel: 'incident_gone' };
      body = JSON.stringify({
        ...base,
        incident: {
          id: incident.id,
          number: incident.number,
          title: incident.title,
          severity: incident.severity,
          status: incident.status,
          started_at: incident.startedAtMs === null ? null : new Date(incident.startedAtMs).toISOString(),
          environment: { id: incident.envId, name: incident.envName },
          reason: subject.reason,
        },
      });
    } else {
      body = JSON.stringify({ ...base, round: { check_id: subject.checkId, env_id: subject.envId, round_at: new Date(subject.roundAt).toISOString() } });
    }
    return { url, body, secret };
  }
}

