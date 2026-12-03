// Release signing of the agent bundle: sha256 of the file plus a detached Ed25519 signature over the file bytes (node:crypto only).
// The private key never lives in the repository: the packaging script reads it from the file named by DOZOR_SIGNING_KEY_FILE.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

export type VerifyFailure = 'sha256-format' | 'sha256-name' | 'sha256-mismatch' | 'signature-format' | 'signature-invalid' | 'key-invalid';
export type VerifyResult = { readonly ok: true } | { readonly ok: false; readonly reason: VerifyFailure };

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** The content of `<artifact>.sha256`: the format of `sha256sum`, so `sha256sum -c` checks it too. */
export function sha256Line(data: Uint8Array, name: string): string {
  return `${sha256Hex(data)}  ${name}\n`;
}

/** Detached signature over the bytes of the file, base64 on one line. Throws when the key is not an Ed25519 private key. */
export function signBytes(data: Uint8Array, privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('the signing key must be an Ed25519 private key');
  return `${sign(null, data, key).toString('base64')}\n`;
}

/** Never throws: a bad key or a malformed file is a failed check. */
export function verifyArtifact(input: {
  readonly data: Uint8Array;
  /** The file name the sha256 line must carry (the basename of the downloaded file). */
  readonly name: string;
  readonly sha256Text: string;
  readonly signatureText: string;
  readonly publicKeyPem: string;
}): VerifyResult {
  const match = /^([0-9a-f]{64}) [ *](.+?)\r?\n?$/.exec(input.sha256Text);
  if (match === null) return { ok: false, reason: 'sha256-format' };
  if (match[2] !== input.name) return { ok: false, reason: 'sha256-name' };
  if (match[1] !== sha256Hex(input.data)) return { ok: false, reason: 'sha256-mismatch' };
  const encoded = input.signatureText.trim();
  if (!/^[A-Za-z0-9+/]{86}==$/.test(encoded)) return { ok: false, reason: 'signature-format' };
  try {
    const key = createPublicKey(input.publicKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') return { ok: false, reason: 'key-invalid' };
    return verify(null, input.data, key, Buffer.from(encoded, 'base64')) ? { ok: true } : { ok: false, reason: 'signature-invalid' };
  } catch {
    return { ok: false, reason: 'key-invalid' };
  }
}
