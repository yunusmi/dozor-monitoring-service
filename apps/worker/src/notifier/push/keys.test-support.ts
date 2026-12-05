// Keys and JWT checks of the push tests: generated per run, never a real credential.
import { generateKeyPairSync, type KeyObject, verify } from 'node:crypto';
import { expect } from 'vitest';

export const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
export const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });

function parts(jwt: string): { header: Record<string, unknown>; claims: Record<string, unknown>; input: Buffer; signature: Buffer } {
  const [h, c, s] = jwt.split('.');
  if (h === undefined || c === undefined || s === undefined) throw new Error('not a JWT');
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as Record<string, unknown>,
    input: Buffer.from(`${h}.${c}`),
    signature: Buffer.from(s, 'base64url'),
  };
}

/** Verifies an ES256 JWT the way APNs does: P-256 public key, signature r||s (64 bytes). */
export function verifyEs256(jwt: string, publicKey: KeyObject): { header: Record<string, unknown>; claims: Record<string, unknown> } {
  const p = parts(jwt);
  expect(p.signature).toHaveLength(64);
  expect(verify('sha256', p.input, { key: publicKey, dsaEncoding: 'ieee-p1363' }, p.signature)).toBe(true);
  return { header: p.header, claims: p.claims };
}

export function verifyRs256(jwt: string, publicKey: KeyObject): { header: Record<string, unknown>; claims: Record<string, unknown> } {
  const p = parts(jwt);
  expect(verify('sha256', p.input, publicKey, p.signature)).toBe(true);
  return { header: p.header, claims: p.claims };
}
