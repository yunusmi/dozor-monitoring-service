// Leaked passwords (Q-12, owner answer 2026-12-23): an offline list bundled with the API, never a network call (an external breach
// service such as HIBP is not reliably reachable from the RU region). The list is a generated module (list.data.ts, made by
// build-list.ts): gzip of newline-separated entries in base64, so the production bundle carries it without a file next to it.
// It is decoded once, on first use, into a Set of comparison keys. Source, licence and format: README.md here.
//
// A list that does not decode, or does not hold the number of entries it declares, is an error on every check (a refused new
// password, 500), never an empty list: a broken deploy must not silently accept every leaked password. Login does not use the list.
import { gunzipSync, gzipSync } from 'node:zlib';
import { LEAKED_LIST } from './list.data.ts';

/** The shape of the generated list.data.ts. */
export interface LeakedListData {
  /** True while the bundled file is the small stand-in, not the real list (README.md). */
  readonly placeholder: boolean;
  /** Where the input came from (URL with the commit), as given to build-list.ts. */
  readonly source: string;
  /** SHA-256 of the input file, hex. */
  readonly sha256: string;
  /** Number of distinct entries; the decoded list must hold exactly these. */
  readonly entries: number;
  /** gzip of the entries joined with '\n', base64. */
  readonly gzip: string;
}

export class LeakedListError extends Error {
  override readonly name = 'LeakedListError';
}

/**
 * Comparison form of a password and of a list entry: compatibility forms and case do not hide a match (the same normalisation as the
 * short list of passwords.ts).
 */
export function leakedKey(password: string): string {
  return password.normalize('NFKC').toLowerCase();
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** gzip + base64 of the entries in the order given (build-list.ts). At least one entry, none empty or with a line break. */
export function encodeLeakedList(entries: readonly string[]): string {
  if (entries.length === 0) throw new LeakedListError('the list is empty');
  if (entries.some((entry) => entry === '' || entry.includes('\n') || entry.includes('\r'))) {
    throw new LeakedListError('an entry is empty or contains a line break');
  }
  return gzipSync(Buffer.from(entries.join('\n'), 'utf8'), { level: 9 }).toString('base64');
}

/**
 * The Set of comparison keys of an encoded list. Throws LeakedListError when the text is not base64 or not gzip, or when the number
 * of distinct keys is not `expected` (at least 1).
 */
export function decodeLeakedList(gzip: string, expected: number): ReadonlySet<string> {
  if (!Number.isSafeInteger(expected) || expected < 1) throw new LeakedListError('the list declares no entries');
  // Buffer.from(…, 'base64') skips characters it does not know instead of failing: check the alphabet first.
  if (gzip.length === 0 || gzip.length % 4 !== 0 || !BASE64.test(gzip)) throw new LeakedListError('the list is not base64');
  let text: string;
  try {
    text = gunzipSync(Buffer.from(gzip, 'base64')).toString('utf8');
  } catch (error) {
    throw new LeakedListError('the list is not gzip', { cause: error });
  }
  const keys = new Set<string>();
  for (const line of text.split('\n')) {
    const key = leakedKey(line);
    if (key !== '') keys.add(key);
  }
  if (keys.size !== expected) throw new LeakedListError(`the list holds ${keys.size} entries, ${expected} declared`);
  return keys;
}

type Loaded = { readonly ok: true; readonly keys: ReadonlySet<string> } | { readonly ok: false; readonly error: LeakedListError };
let loaded: Loaded | null = null;

/** The bundled list, decoded on the first call and kept for the life of the process (a failure too: it is not decoded again). */
export function bundledLeakedList(): ReadonlySet<string> {
  if (loaded === null) {
    const data: LeakedListData = LEAKED_LIST;
    try {
      loaded = { ok: true, keys: decodeLeakedList(data.gzip, data.entries) };
    } catch (error) {
      loaded = { ok: false, error: error instanceof LeakedListError ? error : new LeakedListError('the list cannot be read', { cause: error }) };
    }
  }
  if (!loaded.ok) throw loaded.error;
  return loaded.keys;
}

/** Whether the password, in comparison form, is on the bundled list. */
export function isLeakedPassword(password: string): boolean {
  return bundledLeakedList().has(leakedKey(password));
}
