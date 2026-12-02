// The ONLY file of the web app that imports @dozor/contracts (the tests of this directory may too, to compare with it).
// When the package changes, only this file changes. Everything else in the app imports from here.
import { ERROR_CODES, IdempotencyKey, toClient } from '@dozor/contracts/common';
import { Me } from '@dozor/contracts/me';
import { MAX_WS_ENVS, WS_EVENT_TYPES, parseServerEvent, type ServerEvent } from '@dozor/contracts/ws';

/** Closed list of machine-readable error codes of the server. */
export const KNOWN_ERROR_CODES: readonly string[] = ERROR_CODES;
export type KnownErrorCode = (typeof ERROR_CODES)[number];

export const KNOWN_WS_EVENT_TYPES: readonly string[] = WS_EVENT_TYPES;

/** How many environments one subscription may name (the WebSocket contract). */
export const MAX_SUBSCRIBED_ENVS: number = MAX_WS_ENVS;

/** A parsed server event in the open form of the contract (an enum value added later stays a string). */
export type { ServerEvent };
export { parseServerEvent };

const CLIENT_ME = toClient(Me);

/** `GET /me` as the tolerant client schema reads it (typed by the contract); null when the answer does not match. */
export function parseMeResponse(raw: unknown) {
  const parsed = CLIENT_ME.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The Idempotency-Key of a POST exactly as the contract defines it (8-255 printable ASCII characters). */
export function isValidIdempotencyKey(key: string): boolean {
  return IdempotencyKey.safeParse(key).success;
}
