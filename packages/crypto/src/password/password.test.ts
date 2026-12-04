import { hash as argonHash } from '@node-rs/argon2';
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { Secret } from '../redact/index.ts';
import {
  createPasswordHasher,
  MAX_PASSWORD_BYTES,
  needsRehash,
  PASSWORD_HASH_PARAMS,
  PasswordError,
  type PasswordErrorCode,
  passwordProblem,
  type PasswordVerification,
} from './index.ts';
import { internals } from './password.ts';

// Real argon2id: every hash takes about 0.1 s.
const hasher = createPasswordHasher({ maxConcurrent: 2, maxQueued: 16 });
/** The same hasher for calls that break the types, as untrusted callers may. */
const loose: {
  hash(password: unknown): Promise<string>;
  verify(stored: unknown, password: unknown): Promise<PasswordVerification>;
} = hasher;
const PHC = /^\$argon2id\$v=19\$m=65536,t=3,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/;
const secret = (text: string): Secret<string> => new Secret(text);

async function refusal(promise: Promise<unknown>): Promise<PasswordError> {
  const error: unknown = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (!(error instanceof PasswordError)) throw new Error('expected a PasswordError');
  return error;
}

function thrown(run: () => unknown): PasswordError {
  try {
    run();
  } catch (error) {
    if (error instanceof PasswordError) return error;
    throw error;
  }
  throw new Error('expected a PasswordError');
}

describe('parameters', () => {
  it('are argon2id, 64 MiB, 3 passes, 1 lane, 32 bytes, and are written into the hash', async () => {
    expect(PASSWORD_HASH_PARAMS).toEqual({ memoryCost: 65_536, timeCost: 3, parallelism: 1, outputLen: 32 });
    const stored = await hasher.hash(secret('correct horse battery staple'));
    expect(stored).toMatch(PHC);
    expect(stored.length).toBeLessThanOrEqual(512);
  });

  it('a fresh salt every time', async () => {
    const [a, b] = await Promise.all([hasher.hash(secret('same password 1')), hasher.hash(secret('same password 1'))]);
    expect(a === b).toBe(false);
    expect(await hasher.verify(a, secret('same password 1'))).toEqual({ ok: true, rehash: false });
    expect(await hasher.verify(b, secret('same password 1'))).toEqual({ ok: true, rehash: false });
  });

  it('the hash compared with for a missing account has the current parameters', () => {
    expect(internals.DUMMY_HASH).toMatch(PHC);
    expect(needsRehash(internals.DUMMY_HASH)).toBe(false);
  });
});

describe('verify', () => {
  it('accepts the password and nothing else', async () => {
    const stored = await hasher.hash(secret('Пароль-Длинный 12'));
    expect(await hasher.verify(stored, secret('Пароль-Длинный 12'))).toEqual({ ok: true, rehash: false });
    const wrong = ['пароль-длинный 12', 'Пароль-Длинный 12 ', ' Пароль-Длинный 12', 'Пароль-Длинный 1', 'Пароль-Длинный 13'];
    for (const other of wrong) expect(await hasher.verify(stored, secret(other))).toEqual({ ok: false });
  });

  it('without a stored hash the answer is false, also for the password of the dummy hash', async () => {
    expect(await hasher.verify(null, secret('anything at all'))).toEqual({ ok: false });
    expect(await hasher.verify(null, secret(''))).toEqual({ ok: false });
  });

  it('an invalid password is false, not an exception', async () => {
    const stored = await hasher.hash(secret('a valid password'));
    const wrong: unknown[] = ['a valid password', null, undefined, 5, new Secret(5), secret(''), secret('a\ud800'), secret('x'.repeat(257))];
    for (const password of wrong) {
      expect(await loose.verify(stored, password)).toEqual({ ok: false });
    }
  });
});

describe('normalisation (NFKC) and length', () => {
  it.each([
    ['full-width letters and digits', 'ｐａｓｓｗｏｒｄ１２３', 'password123'],
    ['composed and decomposed letters', 'café au lait', 'café au lait'],
    ['a ligature', 'ﬁnal password', 'final password'],
    ['the Cyrillic short i', 'й-пароль-000', 'й-пароль-000'],
  ])('%s give the same password', async (_name, typed, other) => {
    const stored = await hasher.hash(secret(typed));
    expect(await hasher.verify(stored, secret(other))).toEqual({ ok: true, rehash: false });
  });

  it('counts bytes of UTF-8 after normalisation', () => {
    expect(MAX_PASSWORD_BYTES).toBe(256);
    expect(passwordProblem(secret('a'.repeat(256)))).toBeNull();
    expect(passwordProblem(secret('a'.repeat(257)))).toBe('password_too_long');
    expect(passwordProblem(secret('ж'.repeat(128)))).toBeNull();
    expect(passwordProblem(secret('ж'.repeat(128) + 'a'))).toBe('password_too_long');
    expect(passwordProblem(secret('😀'.repeat(64)))).toBeNull();
    expect(passwordProblem(secret('😀'.repeat(64) + 'a'))).toBe('password_too_long');
    // 100 full-width letters take 300 bytes, after NFKC 100.
    expect(passwordProblem(secret('ａ'.repeat(100)))).toBeNull();
    // U+FDFA becomes 18 characters (33 bytes): 8 of them fit before NFKC, not after.
    expect(passwordProblem(secret('ﷺ'.repeat(8)))).toBe('password_too_long');
  });

  it('refuses a long input before the normalisation', () => {
    const normalize = vi.spyOn(String.prototype, 'normalize');
    try {
      expect(passwordProblem(secret('a'.repeat(1025)))).toBe('password_too_long');
      expect(normalize).not.toHaveBeenCalled();
      expect(passwordProblem(secret('a'.repeat(200)))).toBeNull();
      expect(normalize).toHaveBeenCalledWith('NFKC');
    } finally {
      normalize.mockRestore();
    }
  });

  // Message, own enumerable fields and the cause; not the stack, which carries the checkout path.
  const visibleText = (error: Error): string => {
    const fields = Object.fromEntries(Object.entries(error).map(([key, value]) => [key, inspect(value, { depth: 4 })]));
    const cause = error.cause instanceof Error ? visibleText(error.cause) : inspect(error.cause);
    return [error.message, JSON.stringify(fields), cause].join('\n');
  };

  it.each<[string, unknown, PasswordErrorCode]>([
    ['a plain string', 'hunter2-plain', 'invalid_password'],
    ['no value', undefined, 'invalid_password'],
    ['a secret number', new Secret(12), 'invalid_password'],
    ['a lone surrogate', secret('pass\udc00word'), 'invalid_password'],
    ['an empty password', secret(''), 'empty_password'],
    ['257 bytes', secret('b'.repeat(257)), 'password_too_long'],
  ])('hash refuses %s with a code and without the value', async (_name, password, code) => {
    expect(passwordProblem(password)).toBe(code);
    const error = await refusal(loose.hash(password));
    expect(error.code).toBe(code);
    expect(error.message).toBe(`password operation refused: ${code}`);
    const text = typeof password === 'string' ? password : Secret.is(password) ? String(password.expose()) : '';
    if (text !== '') expect(visibleText(error).includes(text)).toBe(false);
  });

  it('keeps spaces and the letter case', async () => {
    const stored = await hasher.hash(secret('  Two Spaces  '));
    expect(await hasher.verify(stored, secret('two spaces'))).toEqual({ ok: false });
    expect(await hasher.verify(stored, secret('Two Spaces'))).toEqual({ ok: false });
    expect(await hasher.verify(stored, secret('  Two Spaces  '))).toEqual({ ok: true, rehash: false });
  });
});

describe('rehash', () => {
  const password = 'an older password';
  const old = (options: Record<string, unknown>): Promise<string> =>
    argonHash(password, { memoryCost: 65_536, timeCost: 3, parallelism: 1, outputLen: 32, algorithm: 2, ...options });

  it.each<[string, Record<string, unknown>, boolean]>([
    ['the OWASP minimum (19 MiB, 2 passes)', { memoryCost: 19_456, timeCost: 2 }, true],
    ['less memory', { memoryCost: 32_768 }, true],
    ['fewer passes', { timeCost: 2 }, true],
    ['a shorter output', { outputLen: 16 }, true],
    ['a salt of 8 bytes', { salt: randomBytes(8) }, true],
    ['the current parameters', {}, false],
    ['more memory', { memoryCost: 131_072 }, false],
    ['more passes', { timeCost: 4 }, false],
    ['more lanes', { parallelism: 4 }, false],
  ])('%s', async (_name, options, rehash) => {
    const stored = await old(options);
    expect(needsRehash(stored)).toBe(rehash);
    expect(await hasher.verify(stored, secret(password))).toEqual({ ok: true, rehash });
    // Only a correct password asks for a rehash.
    expect(await hasher.verify(stored, secret('another password'))).toEqual({ ok: false });
  });
});

describe('stored hashes', () => {
  const valid = internals.DUMMY_HASH;
  const salt = valid.split('$')[4] ?? '';
  const digest = valid.split('$')[5] ?? '';

  it.each<[string, unknown]>([
    ['a plain password', 'correct horse battery'],
    ['argon2i', valid.replace('argon2id', 'argon2i')],
    ['argon2d', valid.replace('argon2id', 'argon2d')],
    ['version 16', valid.replace('v=19', 'v=16')],
    ['bcrypt', '$2b$12$C6UzMDM.H6dfI/f/IKxGhuK9eb9eJ6JzvXpqGbJ4l3Z8v1Kp7Fo8W'],
    ['4 GiB of memory', `$argon2id$v=19$m=4194304,t=3,p=1$${salt}$${digest}`],
    ['257 MiB of memory', `$argon2id$v=19$m=263168,t=3,p=1$${salt}$${digest}`],
    ['17 passes', `$argon2id$v=19$m=65536,t=17,p=1$${salt}$${digest}`],
    ['9 lanes', `$argon2id$v=19$m=65536,t=3,p=9$${salt}$${digest}`],
    ['0 passes', `$argon2id$v=19$m=65536,t=0,p=1$${salt}$${digest}`],
    ['extra fields', `$argon2id$v=19$m=65536,t=3,p=1,keyid=a$${salt}$${digest}`],
    ['no salt', `$argon2id$v=19$m=65536,t=3,p=1$$${digest}`],
    ['a broken salt', `$argon2id$v=19$m=65536,t=3,p=1$${salt.slice(0, -1)}!$${digest}`],
    ['a trailing line end', `${valid}\n`],
    ['600 characters', `${valid}${'A'.repeat(600 - valid.length)}`],
    ['a number', 5],
    ['an empty string', ''],
  ])('%s is refused without its value', async (_name, stored) => {
    const error = await refusal(loose.verify(stored, secret('whatever 123')));
    expect(error.code).toBe('invalid_hash');
    expect(error.message).toBe('password operation refused: invalid_hash');
    if (typeof stored === 'string') expect(thrown(() => needsRehash(stored)).code).toBe('invalid_hash');
  });
});

describe('createPasswordHasher', () => {
  it.each<[string, unknown]>([
    ['no options', undefined],
    ['null', null],
    ['no queue', { maxConcurrent: 1 }],
    ['no concurrency', { maxQueued: 1 }],
    ['zero calls at once', { maxConcurrent: 0, maxQueued: 1 }],
    ['65 calls at once', { maxConcurrent: 65, maxQueued: 1 }],
    ['a fraction', { maxConcurrent: 1.5, maxQueued: 1 }],
    ['a string', { maxConcurrent: '2', maxQueued: 1 }],
    ['NaN', { maxConcurrent: Number.NaN, maxQueued: 1 }],
    ['a negative queue', { maxConcurrent: 1, maxQueued: -1 }],
    ['an endless queue', { maxConcurrent: 1, maxQueued: Number.POSITIVE_INFINITY }],
  ])('refuses %s', (_name, options) => {
    expect(thrown(() => Reflect.apply(createPasswordHasher, undefined, [options])).code).toBe('invalid_options');
  });

  it('accepts the bounds', () => {
    expect(() => createPasswordHasher({ maxConcurrent: 1, maxQueued: 0 })).not.toThrow();
    expect(() => createPasswordHasher({ maxConcurrent: 64, maxQueued: 10_000 })).not.toThrow();
  });
});
