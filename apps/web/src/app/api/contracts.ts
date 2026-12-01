// The ONLY file of the web app that imports @dozor/contracts. The package is being reworked (literal descriptors, named exports):
// when it changes, only this file changes. Everything else in the app imports from here.
import { ERROR_CODES } from '@dozor/contracts/common';
import { WS_EVENT_TYPES, parseServerEvent, type WsServerEvent } from '@dozor/contracts/ws';

/** Closed list of machine-readable error codes of the server. */
export const KNOWN_ERROR_CODES: readonly string[] = ERROR_CODES;
export type KnownErrorCode = (typeof ERROR_CODES)[number];

export const KNOWN_WS_EVENT_TYPES: readonly string[] = WS_EVENT_TYPES;
export type ServerEvent = WsServerEvent;

export { parseServerEvent };
