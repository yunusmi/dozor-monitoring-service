// The shared adapter over @dozor/contracts: the types and helpers used by app/ and by more than one feature, re-exported to features
// through app/public. Besides this file only tests and the one adapter of a feature (features/<id>/contract.ts, so its schemas stay
// in the lazy chunk of the feature) may import the package (docs/DECISIONS.md, 2026-12-04). Enforced by contracts-boundary.test.ts.
import { configuredRegions, type Region, ERROR_CODES, IdempotencyKey, SecretName, SecretValue, hasControl, parseLoginSecret, toClient } from '@dozor/contracts/common';
import { Me } from '@dozor/contracts/me';
import { Secret } from '@dozor/contracts/secrets';
import { MAX_WS_ENVS, WS_EVENT_TYPES, parseServerEvent, type ServerEvent } from '@dozor/contracts/ws';

/** Match the API's DOZOR_REGIONS when building a self-hosted web panel. */
export function storageRegions(): readonly [Region, ...Region[]] {
  return configuredRegions(import.meta.env['VITE_DOZOR_REGIONS']);
}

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

// For features (re-exported by app/public): the client form of a schema, and the schemas and rules a feature validates with.
export { toClient };
/** Secrets (S6): the row schema, the name and value rules, and the login value (`user:password`) checks. */
export { Secret, SecretName, SecretValue, hasControl, parseLoginSecret };
