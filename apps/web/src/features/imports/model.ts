import { can } from '@dozor/core/config';
import { IMPORT_SOURCES } from './contract';
import type { ImportSourceId } from './source';

/** Client check before the upload: the API refuses a file over 1 MiB (apps/api/src/modules/imports/limits.ts). */
export const MAX_FILE_BYTES = 1_048_576;
/** The API sends the token in a header: printable ASCII only, 1..4096 characters (the contract). */
export const MAX_TOKEN_LENGTH = 4096;
/** At most this many rows of one list are drawn; the rest is counted (the API answers up to 5000 per list). */
export const MAX_ROWS = 300;

export interface SourceInfo {
  readonly id: ImportSourceId;
  /** Uptime Kuma has no URL import (no HTTP API for monitors). */
  readonly urlAllowed: boolean;
  /** Open product question: Prometheus may run without auth, so its token is optional; the others need one. */
  readonly tokenRequired: boolean;
}

export const SOURCES: readonly SourceInfo[] = [
  { id: 'grafana', urlAllowed: true, tokenRequired: true },
  { id: 'uptime-kuma', urlAllowed: false, tokenRequired: false },
  { id: 'prometheus', urlAllowed: true, tokenRequired: false },
  { id: 'pagerduty', urlAllowed: true, tokenRequired: true },
];

export function sourceInfo(id: ImportSourceId): SourceInfo {
  const found = SOURCES.find((s) => s.id === id);
  if (found === undefined) throw new RangeError('unknown import source');
  return found;
}

/** Every source of the contract has a card (a source added to the contract without one fails here, in the test). */
export const KNOWN_SOURCE_IDS: readonly string[] = IMPORT_SOURCES;

/** rbac `imports.manage`: admin and up, reach company, so a member limited to some environments may not. Unknown role: no. */
export function canImport(role: string | undefined, unrestrictedScope: boolean | undefined): boolean {
  return role !== undefined && can({ role, envScope: unrestrictedScope === true ? null : [] }, 'imports.manage');
}

export function fileTooLarge(size: number): boolean {
  return size > MAX_FILE_BYTES;
}

/** A token that the API accepts in a header: printable ASCII. */
export function tokenIsValid(token: string): boolean {
  return token.length >= 1 && token.length <= MAX_TOKEN_LENGTH && /^[\x20-\x7e]+$/.test(token);
}

/** https only: the API fetches over https and refuses anything else. */
export function urlIsValid(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.username === '' && u.password === '' && url.length <= 2048;
  } catch {
    return false;
  }
}

/** Seconds of a Retry-After header (integer form), within a sane range; null otherwise. */
export function retryAfterSeconds(header: string | null): number | null {
  if (header === null || !/^\d{1,5}$/.test(header.trim())) return null;
  const n = Number(header);
  return n >= 1 && n <= 3600 ? n : null;
}
