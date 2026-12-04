// What the customer publishes to prove a domain (BUSINESS_LOGIC 12: DNS TXT or a file). The challenge is random, made once per
// domain of a company, and published by the customer: it is not a secret, but it is never derived from anything guessable, so a
// company can only prove a domain by changing its DNS zone or its web server.
import { randomBytes } from 'node:crypto';

/** The name of the TXT record below the domain. */
export const TXT_PREFIX = '_dozor-verification';
/** The value of the TXT record and the content of the file start with this. */
export const VALUE_PREFIX = 'dozor-verification=';
/** The file, served over https by the domain itself (no redirects, see verifier.ts). */
export const FILE_PATH = '/.well-known/dozor-verification.txt';

/** 32 random bytes as base64url: 43 characters, inside the 16..128 of the column. */
export function newChallenge(random: (size: number) => Buffer = randomBytes): string {
  const bytes = random(32);
  if (!Buffer.isBuffer(bytes) || bytes.length !== 32) throw new RangeError('the random source gave a wrong number of bytes');
  return bytes.toString('base64url');
}

export const expectedValue = (challenge: string): string => `${VALUE_PREFIX}${challenge}`;

export interface Instructions {
  readonly method: 'dns' | 'file';
  /** DNS: the record name; file: the URL. */
  readonly target: string;
  /** DNS: the TXT value; file: the whole content of the file. */
  readonly content: string;
}

export function instructionsOf(domain: string, method: 'dns' | 'file', challenge: string): Instructions {
  return method === 'dns'
    ? { method, target: `${TXT_PREFIX}.${domain}`, content: expectedValue(challenge) }
    : { method, target: `https://${domain}${FILE_PATH}`, content: expectedValue(challenge) };
}
