// Published vectors: the GCM specification of McGrew and Viega (NIST), RFC 5869, RFC 4231, FIPS 180-4.
import { createSecretKey, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { aesGcmOpen, aesGcmSeal, hkdfSha256, hmacSha256, sha256 } from './primitives.ts';

const hex = (text: string): Buffer => Buffer.from(text, 'hex');
const key = (text: string): KeyObject => createSecretKey(hex(text));

const PLAINTEXT_60 =
  'd9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a72' +
  '1c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39';
const CIPHERTEXT_60 =
  '522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa' +
  '8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662';
const KEY_15 = 'feffe9928665731c6d6a8f9467308308'.repeat(2);
const ZERO_KEY = '00'.repeat(32);
const ZERO_IV = '00'.repeat(12);

const CASE_16 = {
  key: KEY_15, iv: 'cafebabefacedbaddecaf888', aad: 'feedfacedeadbeeffeedfacedeadbeefabaddad2',
  p: PLAINTEXT_60, c: CIPHERTEXT_60, t: '76fc6ece0f4e1768cddf8853bb2d551b',
};

const GCM = [
  { name: '13', key: ZERO_KEY, iv: ZERO_IV, aad: '', p: '', c: '', t: '530f8afbc74536b9a963b4f1c4cb738b' },
  {
    name: '14', key: ZERO_KEY, iv: ZERO_IV, aad: '', p: '00'.repeat(16),
    c: 'cea7403d4d606b6e074ec5d3baf39d18', t: 'd0d1c8a799996bf0265b98b5d48ab919',
  },
  {
    name: '15', key: KEY_15, iv: 'cafebabefacedbaddecaf888', aad: '', p: `${PLAINTEXT_60}1aafd255`,
    c: `${CIPHERTEXT_60}898015ad`, t: 'b094dac5d93471bdec1a502270e3cc6c',
  },
  { name: '16', ...CASE_16 },
];

describe('AES-256-GCM', () => {
  it.each(GCM)('GCM test case $name', (v) => {
    const sealed = aesGcmSeal(key(v.key), hex(v.iv), hex(v.aad), hex(v.p));
    expect(sealed.toString('hex')).toBe(v.c + v.t);
    expect(aesGcmOpen(key(v.key), hex(v.iv), hex(v.aad), sealed).toString('hex')).toBe(v.p);
  });

  it('refuses a nonce of another length, a shortened tag and another AAD', () => {
    const v = CASE_16;
    const sealed = hex(v.c + v.t);
    expect(() => aesGcmSeal(key(v.key), hex(v.iv).subarray(1), hex(v.aad), hex(v.p))).toThrow(RangeError);
    expect(() => aesGcmOpen(key(v.key), hex(`${v.iv}00`), hex(v.aad), sealed)).toThrow(RangeError);
    expect(() => aesGcmOpen(key(v.key), hex(v.iv), hex(v.aad), sealed.subarray(0, -1))).toThrow();
    expect(() => aesGcmOpen(key(v.key), hex(v.iv), hex(v.aad), hex(v.t).subarray(0, 12))).toThrow(RangeError);
    expect(() => aesGcmOpen(key(v.key), hex(v.iv), hex('00'), sealed)).toThrow();
  });
});

describe('HKDF-SHA256, RFC 5869', () => {
  it('test case 1', () => {
    const okm = hkdfSha256(key('0b'.repeat(22)), hex('000102030405060708090a0b0c'), hex('f0f1f2f3f4f5f6f7f8f9'), 42);
    expect(okm.toString('hex')).toBe('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865');
  });

  it('test case 3: empty salt and info', () => {
    const okm = hkdfSha256(key('0b'.repeat(22)), Buffer.alloc(0), Buffer.alloc(0), 42);
    expect(okm.toString('hex')).toBe('8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8');
  });
});

describe('HMAC-SHA256, RFC 4231', () => {
  it.each([
    ['1', '0b'.repeat(20), 'Hi There', 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7'],
    ['2', '4a656665', 'what do ya want for nothing?', '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'],
    ['6', 'aa'.repeat(131), 'Test Using Larger Than Block-Size Key - Hash Key First',
      '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54'],
  ])('test case %s', (_name, secret, data, mac) => {
    expect(hmacSha256(hex(secret), Buffer.from(data)).toString('hex')).toBe(mac);
    expect(hmacSha256(key(secret), Buffer.from(data)).toString('hex')).toBe(mac);
  });
});

it('SHA-256, FIPS 180-4', () => {
  expect(sha256('abc').toString('hex')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
