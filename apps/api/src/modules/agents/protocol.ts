// Messages of an agent (packages/contracts/src/agent-protocol): read here and only here, with the bounded parser, never JSON.parse.
// A message that is not understood is refused with a reason (never with its text) and changes nothing.
import { AgentToServer } from '@dozor/contracts/agent-protocol';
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
  | { readonly ok: true; readonly message: AgentMessage; readonly droppedKeys: number }
  | { readonly ok: false; readonly reason: JsonRefusal | 'binary' | 'not_utf8' | 'invalid' };

const utf8 = new TextDecoder('utf-8', { fatal: true });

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
  const message = AgentToServer.safeParse(parsed.value);
  if (!message.success) return { ok: false, reason: 'invalid' };
  return { ok: true, message: message.data, droppedKeys: parsed.droppedKeys };
}
