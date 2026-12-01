import { CheckFailure } from '../node/shared/failure.ts';

export const LIMITS = { values: 500_000, depth: 100 } as const;

/**
 * JSON.parse of an answer whose size is bounded already. The number of values is counted first: 8 MiB of `[[],[],...` would
 * become hundreds of megabytes of objects. Nothing else of the document is touched here.
 */
export function parseJson(body: Buffer): unknown {
  let depth = 0;
  let values = 0;
  let inString = false;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (inString) {
      if (c === 0x5c) i += 1;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) {
      inString = true;
    } else if (c === 0x7b || c === 0x5b) {
      depth += 1;
      values += 1;
    } else if (c === 0x7d || c === 0x5d) {
      depth -= 1;
    } else if (c === 0x2c) {
      values += 1;
    }
    if (values > LIMITS.values || depth > LIMITS.depth) throw new CheckFailure('too_large', { what: 'json' });
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new CheckFailure('bad_response', { what: 'json' });
  }
}
