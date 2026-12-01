import type { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { NetworkError, networkCode } from './errors.ts';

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

// Ends the pipeline at the decoded limit and destroys every stream in it.
class LimitReached extends Error {}

function isDecodingError(error: Error): boolean {
  const code = networkCode(error);
  return code !== null && (code.startsWith('Z_') || code.startsWith('ERR_BROTLI') || code.startsWith('ERR__ERROR'));
}

// Streams the body and stops at the first limit, so memory is bounded by the limits and not by the server.
export async function readBody(stream: Readable, encoding: string, limits: BodyLimits, signal: AbortSignal): Promise<Body> {
  const decoder = decoderOf(encoding);
  const chunks: Buffer[] = [];
  let wireBytes = 0;
  let decoded = 0;
  let truncated = false;

  const meter = async function* (source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    for await (const chunk of source) {
      const room = limits.maxBytes - wireBytes;
      const part = chunk.subarray(0, room);
      wireBytes += part.length;
      if (part.length > 0) yield part;
      if (chunk.length > room) {
        truncated = true;
        return; // leaving the loop destroys the source, what has been read so far is still decoded
      }
    }
  };
  const collect = async (source: AsyncIterable<Buffer>): Promise<void> => {
    for await (const chunk of source) {
      const part = chunk.subarray(0, limits.maxDecodedBytes - decoded);
      decoded += part.length;
      if (decoder !== null) chunks.push(part);
      if (part.length < chunk.length) {
        truncated = true;
        throw new LimitReached();
      }
    }
  };

  try {
    if (decoder === null || decoder === 'identity') await pipeline(stream, meter, collect, { signal });
    else await pipeline(stream, meter, decoder, collect, { signal });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (isDecodingError(error)) {
      // no bytes at all (HEAD, 204) is not a broken stream, and a stream we cut ourselves has no proper end
      if (wireBytes > 0 && !truncated) throw new NetworkError('ERR_CONTENT_DECODING');
    } else if (!(error instanceof LimitReached)) throw error;
  }
  const state = truncated ? 'truncated' : decoder === null ? 'undecodable' : 'complete';
  return { state, wireBytes, data: Buffer.concat(chunks) };
}
