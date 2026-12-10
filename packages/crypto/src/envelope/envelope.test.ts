import { createHash, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { parseKeyring } from '../keyring/index.ts';
import { Secret } from '../redact/index.ts';
import {
  decrypt, DecryptError, encrypt, EncryptError, envelopeKeyId, MAX_PLAINTEXT_BYTES, plaintextProblem, reencrypt, type EnvelopeContext,
} from './index.ts';

const key1 = randomBytes(32).toString('base64');
const key2 = randomBytes(32).toString('base64');
const keyring = parseKeyring(`k1:active:${key1},k2:decrypt:${key2}`);
const ORG = '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b';
const OTHER = '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7c';
const ITEM = '0190a5b2-7c3d-7e4f-8a1b-000000000001';
const ENV = '0190a5b2-7c3d-7e4f-8a1b-000000000002';

const base = { purpose: 'secret-value', orgId: ORG, secretId: ITEM, environmentId: ENV } as const;
const VALUE = 'значение \u{1f511} value';
const secret = new Secret(VALUE);

/** The error of decrypt, or 'opened' when the value came out (the value itself is never printed). */
function outcome(context: unknown, envelope: unknown, ring: unknown = keyring): unknown {
  try {
    Reflect.apply(decrypt, undefined, [ring, context, envelope]);
    return 'opened';
  } catch (error) {
    return error;
  }
}

/** Every refusal looks the same. */
function expectRefused(context: unknown, envelope: unknown, ring: unknown = keyring): void {
  const error = outcome(context, envelope, ring);
  expect(error).toBeInstanceOf(DecryptError);
  if (!(error instanceof DecryptError)) return;
  expect(error.message).toBe('decryption failed');
  expect(Reflect.ownKeys(error).sort()).toEqual(['message', 'name', 'stack']);
}

const contexts: readonly EnvelopeContext[] = [
  base,
  { ...base, environmentId: null },
  { purpose: 'totp-secret', userId: ITEM },
  { purpose: 'heartbeat-token', orgId: ORG, checkId: ITEM },
  { purpose: 'invite-token', orgId: ORG, inviteId: ITEM },
];

describe('round trip', () => {
  it.each(contexts)('$purpose', (context) => {
    const opened = decrypt(keyring, context, encrypt(keyring, context, secret));
    expect(Secret.is(opened)).toBe(true);
    expect(opened.expose() === VALUE).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['a leading BOM', '﻿x'],
    ['NUL and line ends', 'a\0b\r\n'],
    ['exactly the limit', 'a'.repeat(MAX_PLAINTEXT_BYTES)],
    ['exactly the limit in UTF-8', 'я'.repeat(MAX_PLAINTEXT_BYTES / 2)],
  ])('%s', (_name, text) => {
    expect(decrypt(keyring, base, encrypt(keyring, base, new Secret(text))).expose() === text).toBe(true);
  });

  it('the letter case of a UUID does not matter, a Uint8Array that is not a Buffer works', () => {
    const envelope = new Uint8Array(encrypt(keyring, base, secret));
    expect(decrypt(keyring, { ...base, orgId: ORG.toUpperCase() }, envelope).expose() === VALUE).toBe(true);
  });

  it('does not change the stored bytes', () => {
    const envelope = encrypt(keyring, base, secret);
    const copy = Buffer.from(envelope);
    decrypt(keyring, base, envelope);
    expect(envelope.equals(copy)).toBe(true);
  });
});

describe('format', () => {
  it('version, key id, nonce, ciphertext, tag', () => {
    const envelope = encrypt(keyring, base, new Secret('12345'));
    expect(envelope[0]).toBe(1);
    expect(envelope[1]).toBe(2);
    expect(envelope.subarray(2, 4).toString()).toBe('k1');
    expect(envelope).toHaveLength(2 + 2 + 12 + 5 + 16);
    expect(envelopeKeyId(envelope)).toBe('k1');
  });

  it('every nonce is new', () => {
    const nonces = new Set<string>();
    for (let i = 0; i < 2000; i += 1) nonces.add(encrypt(keyring, base, secret).subarray(4, 16).toString('hex'));
    expect(nonces.size).toBe(2000);
  });

  it('the plaintext is not in the envelope', () => {
    expect(encrypt(keyring, base, new Secret('A'.repeat(64))).includes('AAAA')).toBe(false);
  });

  // A storage format, computed outside this package. If this test breaks, values stored earlier cannot be read: add a version, do
  // not update the bytes.
  it.each<[string, EnvelopeContext, string]>([
    ['secret of an environment', base, '01026b3101010101010101010101010133c17f2fded6aaf3d7e37c61bd8059857732415088d5e833254fc826'],
    ['secret of all environments', { ...base, environmentId: null },
      '01026b3102020202020202020202020290433ed188c99275795c5d09a83c350d9c3150a8790ec978afe62990'],
    ['TOTP secret', { purpose: 'totp-secret', userId: ITEM },
      '01026b3103030303030303030303030374bee93e1308dcdebf1ca78c18fa4a82f5803a856b5a2c1b0b4027f1'],
    ['heartbeat token', { purpose: 'heartbeat-token', orgId: ORG, checkId: ITEM },
      '01026b310404040404040404040404046cae92c051d36163be447bdc6d4d6bc0aae4765f75e3849a4c2b0407'],
    ['invite token', { purpose: 'invite-token', orgId: ORG, inviteId: ITEM },
      '01026b31050505050505050505050505bff0da720e3ee6bebf160a04173a1bfa07d8473ac27fdc41777c4c77'],
  ])('a stored value of version 1 opens: %s', (_name, context, stored) => {
    const fixed = parseKeyring(`k1:active:${createHash('sha256').update('dozor test fixture').digest('base64')}`);
    expect(decrypt(fixed, context, Buffer.from(stored, 'hex')).expose()).toBe('known answer');
  });
});

describe('tampering', () => {
  it('every single flipped bit is refused', () => {
    const envelope = encrypt(keyring, base, new Secret('v'));
    for (let i = 0; i < envelope.length * 8; i += 1) {
      const copy = Buffer.from(envelope);
      copy.writeUInt8(copy.readUInt8(i >> 3) ^ (1 << (i & 7)), i >> 3);
      expect(outcome(base, copy)).toBeInstanceOf(DecryptError);
    }
  });

  it('every truncation and an extension are refused', () => {
    const envelope = encrypt(keyring, base, new Secret('v'));
    for (let length = 0; length < envelope.length; length += 1) expectRefused(base, envelope.subarray(0, length));
    expectRefused(base, Buffer.concat([envelope, Buffer.of(0)]));
  });

  it('a swapped key id is refused although both keys exist', () => {
    const envelope = encrypt(keyring, base, secret);
    envelope.write('k2', 2);
    expect(envelopeKeyId(envelope)).toBe('k2');
    expectRefused(base, envelope);
  });

  it('the header is authenticated: the same key under another id is refused', () => {
    const envelope = encrypt(keyring, base, secret);
    envelope.write('k9', 2);
    expectRefused(base, envelope, parseKeyring(`k9:active:${key1}`));
  });

  it('parts of two envelopes cannot be combined', () => {
    const a = encrypt(keyring, base, new Secret('aaaa'));
    const b = encrypt(keyring, base, new Secret('bbbb'));
    for (const border of [10, 16, 20]) expectRefused(base, Buffer.concat([a.subarray(0, border), b.subarray(border)]));
  });

  it('a key that is not in the keyring is refused', () => {
    expectRefused(base, encrypt(keyring, base, secret), parseKeyring(`k2:active:${key2}`));
    expectRefused(base, encrypt(keyring, base, secret), parseKeyring(`k1:active:${key2}`));
  });

  it.each([
    ['undefined', undefined, null],
    ['null', null, null],
    ['a string', 'x', null],
    ['an array', [1, 2, 3], null],
    ['an object with a length', { length: 40, 0: 1 }, null],
    ['an empty buffer', Buffer.alloc(0), null],
    ['version 0', Buffer.alloc(64), null],
    ['version 2', Buffer.concat([Buffer.of(2, 2), Buffer.from('k1'), Buffer.alloc(40)]), null],
    ['a key id of length 0', Buffer.concat([Buffer.of(1, 0), Buffer.alloc(40)]), null],
    ['a key id of length 33', Buffer.concat([Buffer.of(1, 33), Buffer.alloc(400)]), null],
    ['an enormous value', Buffer.alloc(70_000, 1), null],
    ['zeros after a valid header', Buffer.concat([Buffer.of(1, 2), Buffer.from('k1'), Buffer.alloc(40)]), 'k1'],
  ])('malformed: %s', (_name, value, keyId) => {
    expectRefused(base, value);
    expect(Reflect.apply(envelopeKeyId, undefined, [value])).toBe(keyId);
  });

  it('wrong calls give the same error', () => {
    const envelope = encrypt(keyring, base, secret);
    for (const ring of [null, {}, { activeKeyId: 'k1', keyIds: ['k1'] }]) expectRefused(base, envelope, ring);
    for (const context of [undefined, null, {}, { purpose: 'other' }]) expectRefused(context, envelope);
  });
});

describe('binding to the place', () => {
  const places: readonly EnvelopeContext[] = [
    base,
    { ...base, orgId: OTHER },
    { ...base, secretId: OTHER },
    { ...base, environmentId: OTHER },
    { ...base, environmentId: null },
    // The same ids in other roles.
    { ...base, orgId: ITEM, secretId: ORG },
    { ...base, secretId: ENV, environmentId: ITEM },
    { purpose: 'totp-secret', userId: ITEM },
    { purpose: 'totp-secret', userId: ORG },
    { purpose: 'heartbeat-token', orgId: ORG, checkId: ITEM },
    { purpose: 'heartbeat-token', orgId: OTHER, checkId: ITEM },
    { purpose: 'heartbeat-token', orgId: ORG, checkId: OTHER },
    { purpose: 'invite-token', orgId: ORG, inviteId: ITEM },
    { purpose: 'invite-token', orgId: OTHER, inviteId: ITEM },
    { purpose: 'invite-token', orgId: ORG, inviteId: OTHER },
    { purpose: 'invite-token', orgId: ITEM, inviteId: ORG },
  ];

  it('a value opens only in its own place', () => {
    for (const [i, from] of places.entries()) {
      const envelope = encrypt(keyring, from, secret);
      for (const [j, to] of places.entries()) {
        if (i === j) expect(outcome(to, envelope)).toBe('opened');
        else expectRefused(to, envelope);
      }
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ['org id undefined', { ...base, orgId: undefined }],
    ['org id null', { ...base, orgId: null }],
    ['org id empty', { ...base, orgId: '' }],
    ['org id nil', { ...base, orgId: '00000000-0000-0000-0000-000000000000' }],
    ['org id not a UUID', { ...base, orgId: 'acme' }],
    ['secret id undefined', { ...base, secretId: undefined }],
    ['environment undefined is not "all environments"', { ...base, environmentId: undefined }],
    ['environment empty', { ...base, environmentId: '' }],
    ['no environment', { purpose: 'secret-value', orgId: ORG, secretId: ITEM }],
    ['user undefined', { purpose: 'totp-secret' }],
    ['check undefined', { purpose: 'heartbeat-token', orgId: ORG }],
    ['heartbeat without an org', { purpose: 'heartbeat-token', checkId: ITEM }],
    ['invite undefined', { purpose: 'invite-token', orgId: ORG }],
    ['invite not a UUID', { purpose: 'invite-token', orgId: ORG, inviteId: 'inv_1' }],
    ['invite without an org', { purpose: 'invite-token', inviteId: ITEM }],
    ['invite under the field name of a check', { purpose: 'invite-token', orgId: ORG, checkId: ITEM }],
    ['unknown purpose', { purpose: 'other', orgId: ORG }],
    ['no purpose', {}],
  ])('invalid context: %s', (_name, context) => {
    expect((): unknown => Reflect.apply(encrypt, undefined, [keyring, context, secret])).toThrow(new EncryptError('invalid_context'));
    expectRefused(context, encrypt(keyring, base, secret));
  });
});

describe('only EncryptError leaves encrypt', () => {
  const marker = 'marker-of-a-value';
  const boom = (): never => {
    throw new Error(marker);
  };
  it.each<[string, unknown, unknown, unknown, string]>([
    ['no context', keyring, undefined, secret, 'invalid_context'],
    ['null context', keyring, null, secret, 'invalid_context'],
    ['a string as context', keyring, 'secret-value', secret, 'invalid_context'],
    ['no keyring', undefined, base, secret, 'invalid_keyring'],
    ['null keyring', null, base, secret, 'invalid_keyring'],
    ['a look-alike keyring', { activeKeyId: 'k1', keyIds: ['k1'], has: () => true }, base, secret, 'invalid_keyring'],
    ['a proxy of a keyring', new Proxy(keyring, {}), base, secret, 'invalid_keyring'],
    ['a throwing getter of the context', keyring, { get purpose() { return boom(); } }, secret, 'encryption_failed'],
    ['a throwing getter of an id', keyring, { ...base, get orgId() { return boom(); } }, secret, 'encryption_failed'],
    ['a throwing proxy as context', keyring, new Proxy({}, { get: boom }), secret, 'encryption_failed'],
  ])('%s', (_name, ring, context, plaintext, code) => {
    let caught: unknown;
    try {
      Reflect.apply(encrypt, undefined, [ring, context, plaintext]);
    } catch (error) {
      caught = error;
    }
    expect(caught instanceof EncryptError ? caught.code : 'no EncryptError').toBe(code);
    expect(inspect(caught, { showHidden: true, depth: 9 }).includes(marker)).toBe(false);
    expect(caught instanceof Error && 'cause' in caught).toBe(false);
  });

  it('reencrypt: DecryptError for a wrong call', () => {
    for (const args of [[undefined, base, Buffer.alloc(0)], [keyring, undefined, encrypt(keyring, base, secret)], [keyring, base, undefined]]) {
      expect(() => Reflect.apply(reencrypt, undefined, args) as unknown).toThrow(DecryptError);
    }
  });

  it('envelopeKeyId never throws', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const hostile = new Proxy(Buffer.alloc(60, 1), { get: boom, getPrototypeOf: boom });
    for (const value of [revoked.proxy, hostile]) expect(Reflect.apply(envelopeKeyId, undefined, [value])).toBeNull();
  });
});

describe('plaintextProblem', () => {
  it('agrees with encrypt, exactly at the limit in bytes', () => {
    const texts = [
      '', 'a', 'a'.repeat(MAX_PLAINTEXT_BYTES), 'a'.repeat(MAX_PLAINTEXT_BYTES + 1), 'я'.repeat(MAX_PLAINTEXT_BYTES / 2),
      `${'я'.repeat(MAX_PLAINTEXT_BYTES / 2)}a`, '€'.repeat(MAX_PLAINTEXT_BYTES), '\ud800', `${'a'.repeat(10)}\udc00`,
    ];
    const problems = texts.map((text) => plaintextProblem(text));
    expect(problems).toEqual([null, null, null, 'plaintext_too_large', null, 'plaintext_too_large', 'plaintext_too_large', 'invalid_plaintext', 'invalid_plaintext']);
    for (const [index, text] of texts.entries()) {
      let code: string | null = null;
      try {
        encrypt(keyring, base, new Secret(text));
      } catch (error) {
        code = error instanceof EncryptError ? error.code : 'another error';
      }
      expect(code).toBe(problems[index]);
    }
  });

  // The contracts allow 65,536 CHARACTERS: the limits differ, and the server must check this one before it writes.
  it('65,536 characters may be too large', () => {
    expect(plaintextProblem('я'.repeat(65_536))).toBe('plaintext_too_large');
  });

  it('a wrong type, also a Secret, is a problem', () => {
    for (const value of [undefined, null, 1, {}, [], secret, Buffer.from('x')]) expect(plaintextProblem(value)).toBe('invalid_plaintext');
  });
});

describe('plaintext', () => {
  it.each<[string, unknown, string]>([
    ['one byte too long', new Secret('a'.repeat(MAX_PLAINTEXT_BYTES + 1)), 'plaintext_too_large'],
    ['too long only in UTF-8', new Secret('я'.repeat(MAX_PLAINTEXT_BYTES / 2 + 1)), 'plaintext_too_large'],
    ['a lone surrogate', new Secret('\ud800'), 'invalid_plaintext'],
    ['a bare string', 'x', 'invalid_plaintext'],
    ['a Secret of a number', new Secret(1), 'invalid_plaintext'],
    ['a look-alike', { expose: () => 'x' }, 'invalid_plaintext'],
    ['undefined', undefined, 'invalid_plaintext'],
  ])('refuses %s', (_name, plaintext, code) => {
    let caught: unknown;
    try {
      Reflect.apply(encrypt, undefined, [keyring, base, plaintext]);
    } catch (error) {
      caught = error;
    }
    expect(caught instanceof EncryptError ? caught.code : 'no EncryptError').toBe(code);
  });

  it('errors quote nothing of the input', () => {
    const marker = 'marker-of-a-value';
    const calls: readonly (() => unknown)[] = [
      (): unknown => Reflect.apply(encrypt, undefined, [keyring, { ...base, orgId: marker }, secret]),
      (): unknown => Reflect.apply(encrypt, undefined, [keyring, base, marker]),
      (): unknown => Reflect.apply(decrypt, undefined, [keyring, base, Buffer.from(marker)]),
      (): unknown => Reflect.apply(decrypt, undefined, [keyring, { purpose: marker }, Buffer.from(marker)]),
    ];
    for (const call of calls) {
      let shown = '';
      try {
        call();
      } catch (error) {
        shown = inspect(error, { showHidden: true, depth: 9 });
      }
      expect(shown.length > 0 && !shown.includes(marker)).toBe(true);
    }
  });
});

describe('rotation', () => {
  const rotated = parseKeyring(`k1:decrypt:${key1},k2:active:${key2}`);
  const onlyNew = parseKeyring(`k2:active:${key2}`);

  it.each(contexts)('moves a value to the active key, after that the old key may go: $purpose', (context) => {
    const old = encrypt(keyring, context, secret);
    const result = reencrypt(rotated, context, old);
    const moved = result.status === 'reencrypted' ? result.envelope : Buffer.alloc(0);
    expect(envelopeKeyId(moved)).toBe('k2');
    expect(decrypt(onlyNew, context, moved).expose() === VALUE).toBe(true);
    expectRefused(context, old, onlyNew);
    expect(reencrypt(rotated, context, moved)).toEqual({ status: 'unchanged' });
  });

  it('a value under the active key is still checked', () => {
    const envelope = encrypt(rotated, base, secret);
    expect(reencrypt(rotated, base, envelope)).toEqual({ status: 'unchanged' });
    envelope.writeUInt8(envelope.readUInt8(envelope.length - 1) ^ 1, envelope.length - 1);
    expect(() => reencrypt(rotated, base, envelope)).toThrow(DecryptError);
  });

  it('cannot move a value to another place or launder a tampered one', () => {
    const old = encrypt(keyring, base, secret);
    expect(() => reencrypt(rotated, { ...base, orgId: OTHER }, old)).toThrow(DecryptError);
    expect(() => reencrypt(onlyNew, base, old)).toThrow(DecryptError);
    old.writeUInt8(old.readUInt8(20) ^ 1, 20);
    expect(() => reencrypt(rotated, base, old)).toThrow(DecryptError);
  });
});
