// Messages of the agent protocol (packages/contracts/src/agent-protocol): what the server sends is read here and only here,
// and nothing leaves the agent without passing the AgentToServer schema.
import {
  AgentCheck,
  AgentToServer,
  CheckRunNow,
  CheckTestEnvelope,
  parseConfigSync,
  SECRET_DELIVERY_DECIDED,
  SecretsDeliver,
  UpdateAvailable,
  type ParsedConfigSync,
} from '@dozor/contracts/agent-protocol';
import type { z } from 'zod';
import { parseBoundedJson, type JsonBounds, type JsonRefusal } from './bounded-json.ts';

/** Largest message of the server, in bytes (the WebSocket refuses a longer frame before it is read). */
export const MAX_SERVER_MESSAGE_BYTES = 16 * 1024 * 1024;
/** Largest message of the agent: a result with its payload, a discovery list. */
export const MAX_AGENT_MESSAGE_BYTES = 512 * 1024;

export const SERVER_JSON_BOUNDS: JsonBounds = Object.freeze({
  maxChars: MAX_SERVER_MESSAGE_BYTES,
  maxDepth: 24,
  maxNodes: 1_000_000,
  maxKeysPerObject: 64,
  // checks and secrets_needed of the contract
  maxItemsPerArray: 5000,
  maxKeyLength: 64,
  // a CA bundle in a secret is up to 64 KiB
  maxStringLength: 70_000,
});

export type ServerMessage =
  | { readonly type: 'config.sync'; readonly sync: Extract<ParsedConfigSync, { ok: true }> }
  | { readonly type: 'check.run_now'; readonly checkId: string }
  /** `check`: null when it is not understood (a kind this agent does not know, a broken config); it is answered `unsupported`. */
  | { readonly type: 'check.test'; readonly requestId: string; readonly check: z.infer<typeof AgentCheck> | null }
  | { readonly type: 'update.available'; readonly version: string }
  | { readonly type: 'secrets.deliver'; readonly secrets: readonly { readonly name: string; readonly envId: string | null; readonly value: string }[] }
  | { readonly type: 'refused'; readonly reason: JsonRefusal | 'not_utf8' | 'not_an_object' | 'unknown_type' | 'invalid' | 'not_decided' };

export interface DecodeOptions {
  /** secrets.deliver is a proposal of the contract (SECRET_DELIVERY_DECIDED); until it is decided it is refused. */
  readonly acceptSecretDelivery?: boolean;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

function textOf(raw: Buffer | ArrayBuffer | Buffer[] | string): string | null {
  if (typeof raw === 'string') return raw;
  try {
    const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (bytes.length > MAX_SERVER_MESSAGE_BYTES) return null;
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

/** One message of the server. Never throws; what is not understood is `refused` with a reason (never with the text). */
export function decodeServerMessage(raw: Buffer | ArrayBuffer | Buffer[] | string, options: DecodeOptions = {}): ServerMessage {
  const text = textOf(raw);
  if (text === null) return { type: 'refused', reason: 'not_utf8' };
  const parsed = parseBoundedJson(text, SERVER_JSON_BOUNDS);
  if (!parsed.ok) return { type: 'refused', reason: parsed.reason };
  const value = parsed.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { type: 'refused', reason: 'not_an_object' };
  const type = (value as { type?: unknown }).type;
  switch (type) {
    case 'config.sync': {
      const sync = parseConfigSync(value);
      return sync.ok ? { type: 'config.sync', sync } : { type: 'refused', reason: 'invalid' };
    }
    case 'check.run_now': {
      const message = CheckRunNow.safeParse(value);
      return message.success ? { type: 'check.run_now', checkId: message.data.check_id } : { type: 'refused', reason: 'invalid' };
    }
    case 'check.test': {
      // Without a request id there is nobody to answer: refused. A check that is not understood is still answered.
      const envelope = CheckTestEnvelope.safeParse(value);
      if (!envelope.success) return { type: 'refused', reason: 'invalid' };
      const check = AgentCheck.safeParse(envelope.data.check);
      return { type: 'check.test', requestId: envelope.data.request_id.toLowerCase(), check: check.success ? check.data : null };
    }
    case 'update.available': {
      const message = UpdateAvailable.safeParse(value);
      return message.success ? { type: 'update.available', version: message.data.version } : { type: 'refused', reason: 'invalid' };
    }
    case 'secrets.deliver': {
      if (!(options.acceptSecretDelivery ?? SECRET_DELIVERY_DECIDED)) return { type: 'refused', reason: 'not_decided' };
      const message = SecretsDeliver.safeParse(value);
      if (!message.success) return { type: 'refused', reason: 'invalid' };
      return { type: 'secrets.deliver', secrets: message.data.secrets.map((s) => ({ name: s.name, envId: s.env_id, value: s.value })) };
    }
    default:
      return { type: 'refused', reason: 'unknown_type' };
  }
}

/** The text of a message of the agent, or null when the message does not pass the contract (it is never sent then). */
export function encodeAgentMessage(message: AgentToServer): string | null {
  const checked = AgentToServer.safeParse(message);
  if (!checked.success) return null;
  const text = JSON.stringify(checked.data);
  return Buffer.byteLength(text, 'utf8') <= MAX_AGENT_MESSAGE_BYTES ? text : null;
}
