import { createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseKeyring } from '../keyring/index.ts';
import { IDEMPOTENCY_MAC_BYTES, idempotencyMac, matchesIdempotencyMac } from './index.ts';

const key1 = randomBytes(32).toString('base64');
const key2 = randomBytes(32).toString('base64');
const key3 = randomBytes(32).toString('base64');
const onlyK1 = parseKeyring(`k1:active:${key1}`);
const request = '{"body":{"token":"glsa_secret"},"endpoint":"x.create","params":{},"query":{}}';

describe('idempotencyMac', () => {
  // Part of the storage format, computed with node:crypto outside this package: a change makes every stored key mismatch for a day.
  it('known answer: HMAC-SHA256 under HKDF(master, "dozor/crypto/v1", "dozor/v1/mac/idempotency") of the length-prefixed fields', () => {
    const master = createHash('sha256').update('dozor test fixture').digest();
    const fixed = parseKeyring(`k1:active:${master.toString('base64')}`);
    const subkey = Buffer.from(hkdfSync('sha256', master, Buffer.from('dozor/crypto/v1'), Buffer.from('dozor/v1/mac/idempotency'), 32));
    const field = (bytes: Buffer): Buffer => Buffer.concat([u32(bytes.length), bytes]);
    const input = Buffer.concat([field(Buffer.from('dozor/idempotency/v1')), field(Buffer.from(request, 'utf8'))]);
    const expected = createHmac('sha256', subkey).update(input).digest();
    expect(idempotencyMac(fixed, request).equals(expected)).toBe(true);
    expect(idempotencyMac(fixed, request)).toHaveLength(IDEMPOTENCY_MAC_BYTES);
  });

  it('is not the bare SHA-256 of the request, and depends on the key', () => {
    const mac = idempotencyMac(onlyK1, request);
    expect(mac.equals(createHash('sha256').update(request).digest())).toBe(false);
    expect(mac.equals(idempotencyMac(parseKeyring(`k1:active:${key2}`), request))).toBe(false);
    expect(mac.equals(idempotencyMac(onlyK1, request))).toBe(true);
    expect(mac.equals(idempotencyMac(onlyK1, `${request} `))).toBe(false);
  });

  it('a dictionary of candidate secrets finds nothing without the key', () => {
    const stored = idempotencyMac(onlyK1, request);
    const guesses = ['glsa_secret', 'glsa_other', ''].map((token) => `{"body":{"token":"${token}"},"endpoint":"x.create","params":{},"query":{}}`);
    for (const guess of guesses) {
      expect(createHash('sha256').update(guess).digest().equals(stored)).toBe(false);
      expect(idempotencyMac(parseKeyring(`k1:active:${key3}`), guess).equals(stored)).toBe(false);
    }
  });

  it('refuses text with a lone surrogate (it would collide with U+FFFD)', () => {
    expect(() => idempotencyMac(onlyK1, 'a\uD800')).toThrow(TypeError);
    expect(idempotencyMac(onlyK1, 'a�')).toHaveLength(32);
  });
});

describe('matchesIdempotencyMac', () => {
  it('matches the MAC of the same request, not of another one', () => {
    const stored = idempotencyMac(onlyK1, request);
    expect(matchesIdempotencyMac(onlyK1, request, stored)).toBe(true);
    expect(matchesIdempotencyMac(onlyK1, `${request} `, stored)).toBe(false);
    expect(matchesIdempotencyMac(onlyK1, request, createHash('sha256').update(request).digest())).toBe(false);
  });

  it('a rotation: rows written under the old active key still match, under every step; a removed key no longer does', () => {
    const before = idempotencyMac(onlyK1, request);
    const added = parseKeyring(`k1:active:${key1},k2:decrypt:${key2}`);
    const switched = parseKeyring(`k1:decrypt:${key1},k2:active:${key2}`);
    const removed = parseKeyring(`k2:active:${key2}`);
    expect(matchesIdempotencyMac(added, request, before)).toBe(true);
    expect(matchesIdempotencyMac(switched, request, before)).toBe(true);
    expect(matchesIdempotencyMac(removed, request, before)).toBe(false);
    const after = idempotencyMac(switched, request);
    expect(after.equals(before)).toBe(false);
    expect(matchesIdempotencyMac(switched, request, after)).toBe(true);
    expect(matchesIdempotencyMac(removed, request, after)).toBe(true);
    // An instance still on step 1 reads what the switched one wrote.
    expect(matchesIdempotencyMac(added, request, after)).toBe(true);
  });

  it('false for anything malformed, never throws', () => {
    const stored = idempotencyMac(onlyK1, request);
    for (const bad of [undefined, null, 'x', stored.toString('hex'), [...stored], stored.subarray(0, 31), Buffer.concat([stored, Buffer.alloc(1)]), Buffer.alloc(0)]) {
      expect(matchesIdempotencyMac(onlyK1, request, bad)).toBe(false);
    }
    for (const canonical of [undefined, null, 42, {}, 'a\uDC00']) expect(matchesIdempotencyMac(onlyK1, canonical, stored)).toBe(false);
    expect(matchesIdempotencyMac(onlyK1, request, new Uint8Array(stored))).toBe(true);
  });
});

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}
