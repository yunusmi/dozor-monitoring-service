// SASL PLAIN and SCRAM (RFC 5802, as Kafka uses it: names and passwords are plain UTF-8 bytes, no channel binding).
import { createHash, createHmac, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { isCleanText, parseLoginSecret } from '@dozor/contracts/common';
import { CheckFailure } from '../node/shared/failure.ts';

export type Mechanism = 'plain' | 'scram-sha-256' | 'scram-sha-512';

export interface Credentials {
  readonly username: string;
  readonly password: string;
}

/**
 * Kafka itself allows 4096 to 16384 iterations. The broker names the number, so it is checked before any hashing: the work
 * runs in the thread pool that the whole process shares, and cannot be cancelled.
 */
export const MIN_ITERATIONS = 4096;
export const MAX_ITERATIONS = 16_384;
const MAX_MESSAGE = 8192;
const MAX_LENGTH = 65_536;

const derive = promisify(pbkdf2);

const usable = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_LENGTH && isCleanText(value);

/**
 * The value of a `login` secret, `username:password` as the contract reads it (the name ends at the first colon). Throws
 * when they could never be sent; also asked when the secret is saved.
 */
export function readCredentials(value: unknown): Credentials {
  if (typeof value !== 'string' || value === '') throw new CheckFailure('secret_missing', { field: 'auth' });
  const login = parseLoginSecret(value);
  if (login === null) throw new CheckFailure('options_invalid', { field: 'auth' });
  const { username, password } = login;
  if (!usable(username)) throw new CheckFailure('options_invalid', { field: 'username' });
  if (!usable(password)) throw new CheckFailure('options_invalid', { field: 'password' });
  return { username, password };
}

export const mechanismName = (mechanism: Mechanism): string => mechanism.toUpperCase();

const bad = (): CheckFailure => new CheckFailure('bad_response', { what: 'sasl' });

interface ServerFirst {
  readonly nonce: string;
  readonly salt: Buffer;
  readonly iterations: number;
}

export function readServerFirst(message: Buffer, clientNonce: string): ServerFirst {
  if (message.length > MAX_MESSAGE) throw bad();
  const match = /^r=([\x21-\x2b\x2d-\x7e]{1,1024}),s=([A-Za-z0-9+/]{4,1024}={0,2}),i=([1-9]\d{0,9})(?:,|$)/.exec(message.toString('latin1'));
  const [, nonce = '', salt = '', count = ''] = match ?? [];
  // The nonce of the server continues ours, otherwise this is the answer to somebody else.
  if (!nonce.startsWith(clientNonce) || nonce.length === clientNonce.length) throw bad();
  const iterations = Number(count);
  if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) throw new CheckFailure('bad_response', { what: 'scram_iterations' });
  return { nonce, salt: Buffer.from(salt, 'base64'), iterations };
}

/** Hashes one after another: a run uses at most one thread of the pool. Brokers of a cluster share the salt. */
export class SaltedPasswords {
  private readonly known = new Map<string, Promise<Buffer>>();
  private last: Promise<unknown> = Promise.resolve();
  private readonly ended: () => boolean;

  /** `ended`: the run is over, what is still waiting is not hashed any more. */
  constructor(ended: () => boolean) {
    this.ended = ended;
  }

  get(password: string, salt: Buffer, iterations: number, digest: 'sha256' | 'sha512'): Promise<Buffer> {
    const key = `${digest} ${iterations} ${salt.toString('base64')}`;
    let value = this.known.get(key);
    if (value === undefined) {
      value = this.last.then(() => {
        if (this.ended()) throw new CheckFailure('aborted');
        return derive(Buffer.from(password, 'utf8'), salt, iterations, digest === 'sha256' ? 32 : 64, digest);
      });
      this.known.set(key, value);
      this.last = value.catch(() => undefined);
    }
    return value;
  }
}

export interface Exchange {
  /** Sends one message and returns the answer. */
  (message: Buffer): Promise<Buffer>;
}

export async function authenticate(mechanism: Mechanism, credentials: Credentials, salted: SaltedPasswords, exchange: Exchange): Promise<void> {
  const { username, password } = credentials;
  if (mechanism === 'plain') {
    await exchange(Buffer.from(`\0${username}\0${password}`, 'utf8'));
    return;
  }
  const digest = mechanism === 'scram-sha-256' ? 'sha256' : 'sha512';
  const hmac = (key: Buffer, data: string): Buffer => createHmac(digest, key).update(data).digest();
  const clientNonce = randomBytes(24).toString('base64url');
  const clientFirst = `n=${username.replaceAll('=', '=3D').replaceAll(',', '=2C')},r=${clientNonce}`;
  const firstBytes = await exchange(Buffer.from(`n,,${clientFirst}`, 'utf8'));
  const { nonce, salt, iterations } = readServerFirst(firstBytes, clientNonce);

  const saltedPassword = await salted.get(password, salt, iterations, digest);
  const clientKey = hmac(saltedPassword, 'Client Key');
  const withoutProof = `c=biws,r=${nonce}`;
  // What the server sent is printable ASCII up to the iterations; latin1 keeps any extension behind it byte by byte.
  const authMessage = Buffer.concat([Buffer.from(`${clientFirst},`, 'utf8'), firstBytes, Buffer.from(`,${withoutProof}`, 'utf8')]);
  const sign = (key: Buffer): Buffer => createHmac(digest, key).update(authMessage).digest();
  const signature = sign(createHash(digest).update(clientKey).digest());
  const proof = Buffer.from(clientKey.map((byte, i) => byte ^ (signature[i] ?? 0)));
  const final = await exchange(Buffer.from(`${withoutProof},p=${proof.toString('base64')}`, 'utf8'));

  if (final.length > MAX_MESSAGE) throw bad();
  const [, kind = '', value = ''] = /^([ve])=([^,]{1,1024})(?:,|$)/.exec(final.toString('latin1')) ?? [];
  if (kind === 'e') throw new CheckFailure('auth_failed');
  const expected = sign(hmac(saltedPassword, 'Server Key'));
  const received = Buffer.from(value, 'base64');
  // A server that does not know the password must not be believed.
  if (kind !== 'v' || received.length !== expected.length || !timingSafeEqual(received, expected)) throw bad();
}
