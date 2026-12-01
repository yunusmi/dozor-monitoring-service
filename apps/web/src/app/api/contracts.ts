// The ONLY file of the web app that imports @dozor/contracts (the tests of this directory may too, to compare with it).
// When the package changes, only this file changes. Everything else in the app imports from here.
import { ERROR_CODES, IdempotencyKey, toClient } from '@dozor/contracts/common';
import { Me } from '@dozor/contracts/me';
import { WS_EVENT_TYPES, parseServerEvent } from '@dozor/contracts/ws';

/** Closed list of machine-readable error codes of the server. */
export const KNOWN_ERROR_CODES: readonly string[] = ERROR_CODES;
export type KnownErrorCode = (typeof ERROR_CODES)[number];

export const KNOWN_WS_EVENT_TYPES: readonly string[] = WS_EVENT_TYPES;

/** What the client needs from any server event: the contract hands over the tolerant (open) form as `unknown`, so it is narrowed here. */
export interface ServerEvent {
  readonly type: string;
  readonly org_id: string;
  readonly env_id: string | null;
}

export function toServerEvent(event: unknown): ServerEvent | null {
  if (typeof event !== 'object' || event === null) return null;
  if (!('type' in event) || !('org_id' in event) || !('env_id' in event)) return null;
  const { type, org_id, env_id } = event;
  if (typeof type !== 'string' || typeof org_id !== 'string') return null;
  if (env_id !== null && typeof env_id !== 'string') return null;
  return { type, org_id, env_id };
}

export { parseServerEvent };

const CLIENT_ME = toClient(Me);

/** Validates a `GET /me` answer with the tolerant client schema (an enum value added later does not fail it); null when malformed. */
export function parseMeResponse(raw: unknown): unknown {
  const parsed = CLIENT_ME.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The Idempotency-Key of a POST exactly as the contract defines it (8-255 printable ASCII characters). */
export function isValidIdempotencyKey(key: string): boolean {
  return IdempotencyKey.safeParse(key).success;
}
