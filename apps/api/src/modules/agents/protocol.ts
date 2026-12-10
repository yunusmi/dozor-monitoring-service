// Messages of an agent (packages/contracts/src/agent-protocol): read here and only here, with the bounded parser, never JSON.parse.
// A message that is not understood is refused with a reason (never with its text) and changes nothing.
import { AgentToServer, DiscoveredItem } from '@dozor/contracts/agent-protocol';
import { z } from 'zod';
import { type JsonBounds, type JsonRefusal, parseBoundedJson } from './bounded-json.ts';

/**
 * Largest message of an agent: the agent sends at most 512 KiB (apps/agent MAX_AGENT_MESSAGE_BYTES). The WebSocket of the gateway is
 * created with this maxPayload, so ws closes a connection with a longer frame (1009) before anything reads it.
 */
export const MAX_AGENT_MESSAGE_BYTES = 512 * 1024;

export const AGENT_JSON_BOUNDS: JsonBounds = Object.freeze({
  maxChars: MAX_AGENT_MESSAGE_BYTES,
  // the envelope, the payload and the depth 8 of JsonPayload
  maxDepth: 10,
  // JsonPayload has at most 5000 nodes; a discovery list of 1000 items has about 4000
  maxNodes: 20_000,
  // JsonPayload: 200 keys per object
  maxKeysPerObject: 200,
  maxItemsPerArray: 1000,
  // the agent cuts keys of a payload to 100 characters
  maxKeyLength: 100,
  // below 16,384 (hashed by length); the agent cuts strings of a payload to 2000
  maxStringLength: 16_000,
});

export type AgentMessage = AgentToServer;

export type Decoded =
  | {
      readonly ok: true;
      readonly message: AgentMessage;
      readonly droppedKeys: number;
      /** Items of a discover.result the contract refused and that were left out (0 for every other message). */
      readonly droppedItems: number;
    }
  | { readonly ok: false; readonly reason: JsonRefusal | 'binary' | 'not_utf8' | 'invalid' };

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * discover.result (T-252) is read item by item: the envelope is strict (no other key, at most 1000 items), an item DiscoveredItem refuses
 * (a kind a newer agent knows, a broken host or port) is left out and counted, so one bad item never drops the whole list. Like the agent's
 * own parseConfigSync for the other direction.
 */
const DiscoverEnvelope = z.strictObject({ type: z.literal('discover.result'), items: z.array(z.unknown()).max(1000) });

function isDiscovery(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Reflect.get(value, 'type') === 'discover.result';
}

function decodeDiscovery(value: unknown, droppedKeys: number): Decoded {
  const envelope = DiscoverEnvelope.safeParse(value);
  if (!envelope.success) return { ok: false, reason: 'invalid' };
  const items: z.infer<typeof DiscoveredItem>[] = [];
  let droppedItems = 0;
  for (const item of envelope.data.items) {
    const parsed = DiscoveredItem.safeParse(item);
    if (parsed.success) items.push(parsed.data);
    else droppedItems += 1;
  }
  return { ok: true, message: { type: 'discover.result', items }, droppedKeys, droppedItems };
}

/** One frame of an agent. Never throws. */
export function decodeAgentMessage(data: Buffer, isBinary: boolean): Decoded {
  if (isBinary) return { ok: false, reason: 'binary' };
  if (data.length > MAX_AGENT_MESSAGE_BYTES) return { ok: false, reason: 'too_large' };
  let text: string;
  try {
    text = utf8.decode(data);
  } catch {
    return { ok: false, reason: 'not_utf8' };
  }
  const parsed = parseBoundedJson(text, AGENT_JSON_BOUNDS);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  if (isDiscovery(parsed.value)) return decodeDiscovery(parsed.value, parsed.droppedKeys);
  const message = AgentToServer.safeParse(parsed.value);
  if (!message.success) return { ok: false, reason: 'invalid' };
  return { ok: true, message: message.data, droppedKeys: parsed.droppedKeys, droppedItems: 0 };
}
