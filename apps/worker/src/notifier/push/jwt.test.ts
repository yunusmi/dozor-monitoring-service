import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ApnsProviderToken, privateKeyOf, PushKeyError, signEs256, signRs256 } from './jwt.ts';
import { ec, rsa, verifyEs256, verifyRs256 } from './keys.test-support.ts';

describe('ES256 (APNs provider token)', () => {
  it('signs a JWT whose signature node:crypto verifies with the public key, base64url without padding', () => {
    const jwt = signEs256({ kid: 'ABC123DEFG' }, { iss: 'TEAM123456', iat: 1_700_000_000 }, ec.privateKey);
    expect(jwt).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const { header, claims } = verifyEs256(jwt, ec.publicKey);
    expect(header).toEqual({ kid: 'ABC123DEFG', alg: 'ES256' });
    expect(claims).toEqual({ iss: 'TEAM123456', iat: 1_700_000_000 });
  });

  it('a changed claim breaks the signature', () => {
    const jwt = signEs256({ kid: 'K' }, { iss: 'T', iat: 1 }, ec.privateKey);
    const [h, , s] = jwt.split('.');
    const forged = `${h}.${Buffer.from(JSON.stringify({ iss: 'X', iat: 1 })).toString('base64url')}.${s}`;
    const p = forged.split('.');
    expect(verify('sha256', Buffer.from(`${p[0]}.${p[1]}`), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(p[2] ?? '', 'base64url'))).toBe(false);
  });
});

describe('RS256 (FCM service-account assertion)', () => {
  it('signs a JWT that verifies with the RSA public key', () => {
    const jwt = signRs256({ kid: 'abc' }, { iss: 'a@b.iam.gserviceaccount.com', iat: 10, exp: 3610 }, rsa.privateKey);
    const { header, claims } = verifyRs256(jwt, rsa.publicKey);
    expect(header).toEqual({ kid: 'abc', alg: 'RS256', typ: 'JWT' });
    expect(claims).toEqual({ iss: 'a@b.iam.gserviceaccount.com', iat: 10, exp: 3610 });
  });
});

describe('privateKeyOf', () => {
  const ecPem = ec.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const rsaPem = rsa.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

  it('reads a PKCS#8 PEM (the .p8 of Apple), also with literal \\n on one line', () => {
    expect(privateKeyOf(ecPem, 'ec-p256').asymmetricKeyType).toBe('ec');
    expect(privateKeyOf(ecPem.replaceAll('\n', '\\n'), 'ec-p256').asymmetricKeyType).toBe('ec');
    expect(privateKeyOf(rsaPem, 'rsa').asymmetricKeyType).toBe('rsa');
  });

  it('refuses another kind of key or curve, and garbage, without the key in the message', () => {
    const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    expect(() => privateKeyOf(rsaPem, 'ec-p256')).toThrow(PushKeyError);
    expect(() => privateKeyOf(p384, 'ec-p256')).toThrow('not an EC P-256 key');
    expect(() => privateKeyOf(ecPem, 'rsa')).toThrow('not an RSA key');
    let message = '';
    try {
      privateKeyOf('-----BEGIN PRIVATE KEY-----\nsecret-material\n-----END PRIVATE KEY-----', 'rsa');
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain('not a PEM private key');
    expect(message).not.toContain('secret-material');
  });
});

describe('ApnsProviderToken', () => {
  const MIN = 60_000;
  const make = () => new ApnsProviderToken({ key: ec.privateKey, keyId: 'KEY1234567', teamId: 'TEAM123456' });

  it('keeps one token for 50 minutes, then makes a new one with the new iat', () => {
    const token = make();
    const t0 = 1_700_000_000_000;
    const first = token.get(t0);
    expect(token.get(t0 + 49 * MIN)).toBe(first);
    const second = token.get(t0 + 50 * MIN);
    expect(second).not.toBe(first);
    expect(verifyEs256(second, ec.publicKey).claims).toEqual({ iss: 'TEAM123456', iat: Math.floor((t0 + 50 * MIN) / 1000) });
    expect(verifyEs256(first, ec.publicKey).header).toEqual({ kid: 'KEY1234567', alg: 'ES256' });
  });

  it('after ExpiredProviderToken a new token is made, but never sooner than 20 minutes after the last (Apple refuses faster updates)', () => {
    const token = make();
    const t0 = 1_700_000_000_000;
    const first = token.get(t0);
    token.invalidate();
    expect(token.get(t0 + 5 * MIN)).toBe(first);
    expect(token.get(t0 + 20 * MIN)).not.toBe(first);
  });

  it('a clock that went back makes a new token instead of keeping one from the future', () => {
    const token = make();
    const first = token.get(1_700_000_000_000);
    expect(token.get(1_700_000_000_000 - MIN)).not.toBe(first);
  });
});
