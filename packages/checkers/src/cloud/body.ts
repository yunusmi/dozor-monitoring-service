import { Readable, type Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { NetworkError, networkCode } from './errors.ts';
import type { WireBody } from './wire.ts';

export const HARD_MAX_BYTES = 10 * 1024 * 1024;

export interface BodyLimits {
  // bytes on the wire
  readonly maxBytes: number;
  // bytes after decompression
  readonly maxDecodedBytes: number;
  // what an over-long body means: the check fails, or only the beginning is read (a json_path condition fails then)
  readonly onExceeded: 'fail' | 'truncate';
}

export interface Body {
  // undecodable: an encoding the checker does not know, `data` is empty
  readonly state: 'complete' | 'truncated' | 'undecodable';
  readonly wireBytes: number;
  readonly data: Buffer;
}

const isLimit = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= HARD_MAX_BYTES;

export const validBodyLimits = (limits: BodyLimits): boolean =>
  isLimit(limits.maxBytes) && isLimit(limits.maxDecodedBytes) && (limits.onExceeded === 'fail' || limits.onExceeded === 'truncate');

function decoderOf(encoding: string): Transform | 'identity' | null {
  switch (encoding.trim().toLowerCase()) {
    case '':
    case 'identity':
      return 'identity';
    case 'gzip':
    case 'x-gzip':
      return createGunzip();
    case 'deflate':
      return createInflate();
    case 'br':
      return createBrotliDecompress();
    default:
      return null; // also a chain of encodings: every layer would multiply a compression bomb
  }
}

function isDecodingError(error: Error): boolean {
  const code = networkCode(error);
  return code !== null && (code.startsWith('Z_') || code.startsWith('ERR_BROTLI') || code.startsWith('ERR__ERROR'));
}

const SLICE = 65_536;

function* slices(bytes: Buffer): Generator<Buffer> {
  for (let at = 0; at < bytes.length; at += SLICE) yield bytes.subarray(at, at + SLICE);
}

// Works on bytes that have already been read and capped: the speed of the decoder has no effect on the connection.
export async function decodeBody(wire: WireBody, encoding: string, limits: BodyLimits, signal: AbortSignal): Promise<Body> {
  const { bytes } = wire;
  const decoder = decoderOf(encoding);
  if (decoder === null) return { state: wire.truncated ? 'truncated' : 'undecodable', wireBytes: bytes.length, data: Buffer.alloc(0) };
  if (decoder === 'identity') {
    const data = bytes.subarray(0, limits.maxDecodedBytes);
    return { state: wire.truncated || data.length < bytes.length ? 'truncated' : 'complete', wireBytes: bytes.length, data };
  }
  const chunks: Buffer[] = [];
  let decoded = 0;
  let truncated = wire.truncated;
  // the pipeline may report its own abort instead of the error that ended it
  let limitReached = false;
  try {
    await pipeline(
      Readable.from(slices(bytes)),
      decoder,
      async (source: AsyncIterable<Buffer>): Promise<void> => {
        for await (const chunk of source) {
          const part = chunk.subarray(0, limits.maxDecodedBytes - decoded);
          decoded += part.length;
          chunks.push(part);
          if (part.length < chunk.length) {
            truncated = true;
            limitReached = true;
            throw new NetworkError('ERR_BODY_LIMIT');
          }
        }
      },
      { signal },
    );
  } catch (error) {
    if (!(error instanceof Error) || signal.aborted) throw error;
    if (!limitReached && isDecodingError(error)) {
      // no bytes at all (HEAD, 204) is not a broken stream, and a stream we cut ourselves has no proper end
      if (bytes.length > 0 && !truncated) throw new NetworkError('ERR_CONTENT_DECODING');
    } else if (!limitReached) throw error;
  }
  return { state: truncated ? 'truncated' : 'complete', wireBytes: bytes.length, data: Buffer.concat(chunks) };
}
