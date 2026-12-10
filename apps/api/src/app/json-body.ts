// The request body: read with a byte limit, checked by a linear scan BEFORE JSON.parse, then parsed.
// Why the scan (Q-38): in the Node 22 of this machine chosen numeric keys and strings make JSON.parse, Map and Set quadratic
// (600 KB of JSON blocked the process for 2.3 s). The scan bounds depth, the number of keys and the number of short numeric strings,
// so such a body is refused in linear time and never reaches the parser.
import type { IncomingMessage } from 'node:http';
import { ApiError } from './errors.ts';

export interface BodyLimits {
  /** Bytes of the body. */
  readonly maxBytes: number;
  /** Nesting of objects and arrays. */
  readonly maxDepth: number;
  /** Keys of all objects together. */
  readonly maxKeys: number;
  /** Strings (keys or values) that read as an integer, `"123"`: the HashDoS input. */
  readonly maxNumericStrings: number;
}

/** 1 MiB is the largest row the database takes (check config, audit diff, stored answer). */
export const DEFAULT_BODY_LIMITS: BodyLimits = { maxBytes: 1024 * 1024, maxDepth: 32, maxKeys: 10_000, maxNumericStrings: 1_000 };

export type ScanProblem = 'depth' | 'keys' | 'numeric_strings';

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
/** A short integer-like string, after its escapes are decoded (`"1"` is `"1"`). */
const NUMERIC = /^-?\d{1,20}$/;
/** Raw characters of the longest string that can still decode to 21 characters (`\uXXXX` each). */
const MAX_NUMERIC_RAW = 21 * 6;

function decodedString(text: string, start: number, end: number, escaped: boolean): string | null {
  if (!escaped) return text.slice(start, end);
  try {
    const value: unknown = JSON.parse(text.slice(start - 1, end + 1));
    return typeof value === 'string' ? value : null;
  } catch {
    return null; // the parser reports it
  }
}

/**
 * One pass over the text, constant work per character. Says nothing about the syntax (the parser does); only counts what makes the
 * parser slow. A string that does not end stops the scan: the parser refuses the text anyway.
 */
export function scanJson(text: string, limits: BodyLimits): ScanProblem | null {
  let depth = 0;
  let keys = 0;
  let numeric = 0;
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === QUOTE) {
      const start = i + 1;
      let escaped = false;
      i = start;
      while (i < n) {
        const s = text.charCodeAt(i);
        if (s === BACKSLASH) {
          escaped = true;
          i += 2;
          continue;
        }
        if (s === QUOTE) break;
        i += 1;
      }
      if (i >= n) return null;
      const end = i;
      i += 1;
      if (end - start <= MAX_NUMERIC_RAW) {
        const value = decodedString(text, start, end, escaped);
        if (value !== null && NUMERIC.test(value)) {
          numeric += 1;
          if (numeric > limits.maxNumericStrings) return 'numeric_strings';
        }
      }
      continue;
    }
    if (c === OPEN_OBJECT || c === OPEN_ARRAY) {
      depth += 1;
      if (depth > limits.maxDepth) return 'depth';
    } else if (c === CLOSE_OBJECT || c === CLOSE_ARRAY) {
      depth -= 1;
    } else if (c === COLON) {
      keys += 1;
      if (keys > limits.maxKeys) return 'keys';
    }
    i += 1;
  }
  return null;
}

const SCAN_MESSAGES: Readonly<Record<ScanProblem, string>> = {
  depth: 'the JSON body is nested too deeply',
  keys: 'the JSON body has too many keys',
  numeric_strings: 'the JSON body has too many numeric strings',
};

/** `application/json`, optionally with `charset=utf-8`; nothing else is a JSON body. */
export function isJsonContentType(header: string | undefined): boolean {
  if (header === undefined) return false;
  const [type = '', ...params] = header.split(';').map((part) => part.trim().toLowerCase());
  if (type !== 'application/json') return false;
  return params.every((param) => param === '' || param === 'charset=utf-8');
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

/** Parses a body text that passed the scan. `undefined` for an empty body. */
export function parseJsonBody(text: string, limits: BodyLimits): unknown {
  if (text.trim() === '') return undefined;
  const problem = scanJson(text, limits);
  if (problem !== null) throw new ApiError('payload_too_large', SCAN_MESSAGES[problem]);
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError('validation_failed', 'the body is not valid JSON', { field: 'body' });
  }
}

const tooLarge = (): ApiError => new ApiError('payload_too_large', 'the request body is too large', { headers: { connection: 'close' } });

/** The client went away while sending: answered as a client error (nobody reads it), never logged as a fault. */
const aborted = (): ApiError => new ApiError('validation_failed', 'the request was aborted', { field: 'body' });

/** A body is announced by a non-zero length or a transfer encoding. */
function announcesBody(request: IncomingMessage): boolean {
  const length = request.headers['content-length'];
  return (length !== undefined && length !== '0') || request.headers['transfer-encoding'] !== undefined;
}

/** A route without a body (body-policy.ts) was sent more than the few bytes of `{}`. */
const noBodyTooLarge = (): ApiError =>
  new ApiError('payload_too_large', 'this endpoint takes no request body', { headers: { connection: 'close' } });

const notJson = (): ApiError => new ApiError('unsupported', 'the body must be application/json', { headers: { connection: 'close' } });

/** A declared Content-Length that is not a plain number, or above `maxBytes`. */
function declaresTooMuch(request: IncomingMessage, maxBytes: number): boolean {
  const declared = request.headers['content-length'];
  return declared !== undefined && (!/^\d{1,15}$/.test(declared) || Number(declared) > maxBytes);
}

/** The client went away before the body ended (a stream destroyed before its end is gone too: it would never end or close again). */
function wasAborted(request: IncomingMessage): boolean {
  return request.readableAborted || (request.destroyed && !request.readableEnded) || (request as { aborted?: boolean }).aborted === true;
}

/**
 * The body bytes, at most `maxBytes`, also for a chunked body without a length. The stream is read by events, not by an async
 * iterator: leaving an iterator early destroys the request and its socket, so the client would get a reset instead of the 413. Past
 * the limit the stream is paused and left unread (the answer closes the connection). A client that goes away is `aborted`.
 */
function readCapped(request: IncomingMessage, maxBytes: number, tooMuch: () => ApiError): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    if (wasAborted(request)) {
      reject(aborted());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const settle = (finish: () => void): void => {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onGone);
      request.off('close', onGone);
      finish();
    };
    const onData = (chunk: unknown): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buffer.length;
      if (size > maxBytes) {
        request.pause();
        settle(() => reject(tooMuch()));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void => settle(() => resolve(Buffer.concat(chunks, size)));
    // An error, or a close before the end: the client went away while sending.
    const onGone = (): void => settle(() => reject(aborted()));
    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onGone);
    request.on('close', onGone);
  });
}

function decodeUtf8(bytes: Buffer): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new ApiError('validation_failed', 'the body is not valid UTF-8', { field: 'body' });
  }
}

/**
 * Reads the whole body of a request with the byte limit. The content type is checked before anything is read; a declared length above
 * the limit is refused before anything is read; a stream that grows past it stops being read. The connection is closed after the
 * answer then. A client that aborts while sending is an aborted request, not a fault of the server.
 */
export async function readJsonBody(request: IncomingMessage, limits: BodyLimits = DEFAULT_BODY_LIMITS): Promise<unknown> {
  if (declaresTooMuch(request, limits.maxBytes)) throw tooLarge();
  if (announcesBody(request) && !isJsonContentType(request.headers['content-type'])) throw notJson();
  const bytes = await readCapped(request, limits.maxBytes, tooLarge);
  if (wasAborted(request)) throw aborted();
  if (bytes.length === 0) return undefined;
  if (!isJsonContentType(request.headers['content-type'])) throw new ApiError('unsupported', 'the body must be application/json');
  return parseJsonBody(decodeUtf8(bytes), limits);
}

/**
 * The body of a route that takes none (body-policy.ts): at most `maxBytes` are read, so a large body (declared, or chunked without a
 * length) is refused with 413 before it is buffered and the connection closed. What fits is JSON for the contract to check (`{}`
 * passes); with `dropsNonJson` (a heartbeat called by `curl -d`) a body that is not declared JSON (form-urlencoded, text, no type) is
 * dropped instead of refused as unsupported. A JSON body is checked by the contract on every route.
 */
export async function readNoBody(request: IncomingMessage, policy: { readonly maxBytes: number; readonly dropsNonJson: boolean }): Promise<unknown> {
  if (declaresTooMuch(request, policy.maxBytes)) throw noBodyTooLarge();
  const json = isJsonContentType(request.headers['content-type']);
  if (!policy.dropsNonJson && announcesBody(request) && !json) throw notJson();
  const bytes = await readCapped(request, policy.maxBytes, noBodyTooLarge);
  if (wasAborted(request)) throw aborted();
  if (bytes.length === 0) return undefined;
  if (!json) {
    if (policy.dropsNonJson) return undefined;
    throw new ApiError('unsupported', 'the body must be application/json');
  }
  return parseJsonBody(decodeUtf8(bytes), DEFAULT_BODY_LIMITS);
}
