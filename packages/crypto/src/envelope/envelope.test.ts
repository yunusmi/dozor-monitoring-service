import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { parseKeyring } from '../keyring/index.ts';
import { Secret } from '../redact/index.ts';
import {
  decrypt, DecryptError, encrypt, EncryptError, envelopeKeyId, MAX_PLAINTEXT_BYTES, reencrypt, type EnvelopeContext,
} from './index.ts';

const key1 = randomBytes(32).toString('base64');
const key2 = randomBytes(32).toString('base64');
const keyring = parseKeyring(`k1:active:${key1},k2:decrypt:${key2}`);
const ORG = '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b';
const OTHER = '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7c';
const ITEM = '0190a5b2-7c3d-7e4f-8a1b-000000000001';
const ENV = '0190a5b2-7c3d-7e4f-8a1b-000000000002';

const base = { purpose: 'secret-value', orgId: ORG, secretId: ITEM, environmentId: ENV } as const;
const channel = { purpose: 'channel-config', orgId: ORG, channelId: ITEM, field: 'hmac_secret' } as const;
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
  channel,
  { purpose: 'heartbeat-token', orgId: ORG, checkId: ITEM },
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

  // A storage format. If this test breaks, values stored earlier cannot be read: add a version, do not update the bytes.
  it('a stored value of version 1 opens', () => {
    const fixed = parseKeyring(`k1:active:${Buffer.from(Array.from({ length: 32 }, (_, i) => (i * i * 5 + i * 3 + 1) % 256)).toString('base64')}`);
    const stored: Readonly<Record<string, string>> = {
      'secret-value':
        '01026b31010101010101010101010101998fee7b2f152f0d20124044aa268a4205f7552c2a4458ad975aa875',
      'totp-secret':
        '01026b31020202020202020202020202dab01b19897920aea8900c435987d40c115bb9bae02ed070b34bb4e7',
      'channel-config':
        '01026b31030303030303030303030303b1f675ee3f501f07c77da9fd5668040f3b8d76176ba9e6c758b30839',
      'heartbeat-token':
        '01026b310404040404040404040404049bfee8414240f4073f62a8245e752e0f7740184e0688082bf255e98f',
    };
    for (const context of contexts.slice(1)) {
      const envelope = Buffer.from(stored[context.purpose] ?? '', 'hex');
      expect(decrypt(fixed, context, envelope).expose()).toBe('known answer');
    }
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
    channel,
    { ...channel, field: 'bot_token' },
    { ...channel, channelId: OTHER },
    { ...channel, orgId: OTHER },
    { purpose: 'heartbeat-token', orgId: ORG, checkId: ITEM },
    { purpose: 'heartbeat-token', orgId: OTHER, checkId: ITEM },
    { purpose: 'heartbeat-token', orgId: ORG, checkId: OTHER },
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
    ['channel undefined', { ...channel, channelId: undefined }],
    ['channel without an org', { ...channel, orgId: undefined }],
    ['field empty', { ...channel, field: '' }],
    ['field missing', { ...channel, field: undefined }],
    ['field with a line end', { ...channel, field: 'x\n' }],
    ['field too long', { ...channel, field: 'x'.repeat(65) }],
    ['check undefined', { purpose: 'heartbeat-token', orgId: ORG }],
    ['heartbeat without an org', { purpose: 'heartbeat-token', checkId: ITEM }],
    ['unknown purpose', { purpose: 'other', orgId: ORG }],
    ['no purpose', {}],
  ])('invalid context: %s', (_name, context) => {
    expect((): unknown => Reflect.apply(encrypt, undefined, [keyring, context, secret])).toThrow(new EncryptError('invalid_context'));
    expectRefused(context, encrypt(keyring, base, secret));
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
