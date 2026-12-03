import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildRelease, run as runPackage } from './package.ts';
import { sha256Hex, verifyArtifact } from './sign.ts';
import { run as runVerify } from './verify.ts';

function keys(type: 'ed25519' | 'ed448' = 'ed25519'): { priv: string; pub: string } {
  const pair = type === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('ed448');
  return {
    priv: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    pub: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

const BUNDLE = Buffer.from('"use strict";console.log("agent");\n');

function verifyRelease(release: ReturnType<typeof buildRelease>, pub: string, over: Partial<Parameters<typeof verifyArtifact>[0]> = {}) {
  return verifyArtifact({
    data: release.artifact,
    name: release.name,
    sha256Text: release.sha256,
    signatureText: release.signature,
    publicKeyPem: pub,
    ...over,
  });
}

describe('release signing', () => {
  const { priv, pub } = keys();

  it('a release verifies with the matching public key, and runs with a shebang', () => {
    const release = buildRelease({ bundle: BUNDLE, version: '1.2.3', privateKeyPem: priv });
    expect(release.name).toBe('dozor-agent-1.2.3.cjs');
    expect(release.artifact.toString().startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(release.sha256).toBe(`${sha256Hex(release.artifact)}  dozor-agent-1.2.3.cjs\n`);
    expect(verifyRelease(release, pub)).toEqual({ ok: true });
  });

  it('keeps an existing shebang', () => {
    const release = buildRelease({ bundle: Buffer.from('#!/usr/bin/env node\nx\n'), version: '1.0.0', privateKeyPem: priv });
    expect(release.artifact.toString().match(/#!/g)).toHaveLength(1);
  });

  it('a tampered file fails on the sha256', () => {
    const release = buildRelease({ bundle: BUNDLE, version: '1.2.3', privateKeyPem: priv });
    const data = Buffer.concat([release.artifact, Buffer.from('//x')]);
    expect(verifyRelease(release, pub, { data })).toEqual({ ok: false, reason: 'sha256-mismatch' });
  });

  it('a tampered file with a recomputed sha256 fails on the signature', () => {
    const release = buildRelease({ bundle: BUNDLE, version: '1.2.3', privateKeyPem: priv });
    const data = Buffer.concat([release.artifact, Buffer.from('//x')]);
    const sha256Text = `${sha256Hex(data)}  ${release.name}\n`;
    expect(verifyRelease(release, pub, { data, sha256Text })).toEqual({ ok: false, reason: 'signature-invalid' });
  });

  it('a wrong public key fails', () => {
    const release = buildRelease({ bundle: BUNDLE, version: '1.2.3', privateKeyPem: priv });
    expect(verifyRelease(release, keys().pub)).toEqual({ ok: false, reason: 'signature-invalid' });
  });

  it('a key of another type, garbage as a key, a bad signature and a bad sha256 file fail without throwing', () => {
    const release = buildRelease({ bundle: BUNDLE, version: '1.2.3', privateKeyPem: priv });
    expect(verifyRelease(release, keys('ed448').pub)).toEqual({ ok: false, reason: 'key-invalid' });
    expect(verifyRelease(release, 'not a key')).toEqual({ ok: false, reason: 'key-invalid' });
    expect(verifyRelease(release, pub, { signatureText: 'AAAA' })).toEqual({ ok: false, reason: 'signature-format' });
    expect(verifyRelease(release, pub, { sha256Text: 'zz' })).toEqual({ ok: false, reason: 'sha256-format' });
    expect(verifyRelease(release, pub, { name: 'other.cjs' })).toEqual({ ok: false, reason: 'sha256-name' });
  });

  it('accepts the binary marker of sha256sum, rejects several lines and uppercase hex', () => {
    const release = buildRelease({ bundle: BUNDLE, version: '1.2.3', privateKeyPem: priv });
    const [hash = '', name = ''] = release.sha256.trim().split('  ');
    expect(verifyRelease(release, pub, { sha256Text: `${hash} *${name}\n` })).toEqual({ ok: true });
    expect(verifyRelease(release, pub, { sha256Text: `${release.sha256}${release.sha256}` })).toEqual({ ok: false, reason: 'sha256-format' });
    expect(verifyRelease(release, pub, { sha256Text: `${hash.toUpperCase()}  ${name}\n` })).toEqual({ ok: false, reason: 'sha256-format' });
  });

  it('a signature of the right characters but the wrong length fails', () => {
    const release = buildRelease({ bundle: BUNDLE, version: '1.2.3', privateKeyPem: priv });
    const body = release.signature.trim().slice(0, -2);
    expect(verifyRelease(release, pub, { signatureText: `${body}AAAA==\n` })).toEqual({ ok: false, reason: 'signature-format' });
    expect(verifyRelease(release, pub, { signatureText: `${body.slice(4)}==` })).toEqual({ ok: false, reason: 'signature-format' });
  });

  it('refuses a non-Ed25519 signing key and a bad version', () => {
    expect(() => buildRelease({ bundle: BUNDLE, version: '1.2.3', privateKeyPem: keys('ed448').priv })).toThrow('Ed25519');
    expect(() => buildRelease({ bundle: BUNDLE, version: 'latest', privateKeyPem: priv })).toThrow('--version');
  });
});

describe('package and verify scripts', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dozor-release-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('package writes the three files and verify accepts them, then rejects a modified file and a wrong key', () => {
    const { priv, pub } = keys();
    writeFileSync(join(dir, 'agent.cjs'), BUNDLE);
    writeFileSync(join(dir, 'release.key'), priv);
    writeFileSync(join(dir, 'release.pub'), pub);
    writeFileSync(join(dir, 'other.pub'), keys().pub);
    const lines: string[] = [];
    const code = runPackage(['--version', '2.0.0', '--input', join(dir, 'agent.cjs'), '--out', join(dir, 'out')], { DOZOR_SIGNING_KEY_FILE: join(dir, 'release.key') }, (l) => lines.push(l));
    expect(code).toBe(0);
    const file = join(dir, 'out', 'dozor-agent-2.0.0.cjs');
    expect(runVerify([file, '--pubkey', join(dir, 'release.pub')], (l) => lines.push(l))).toBe(0);
    expect(runVerify(['--pubkey', join(dir, 'other.pub'), file], (l) => lines.push(l))).toBe(1);
    writeFileSync(file, `${readFileSync(file, 'utf8')}//evil`);
    expect(runVerify([file, '--pubkey', join(dir, 'release.pub')], (l) => lines.push(l))).toBe(1);
    expect(lines.at(-1)).toBe('FAILED: sha256-mismatch');
    expect(runVerify([join(dir, 'missing.cjs'), '--pubkey', join(dir, 'release.pub')], () => undefined)).toBe(1);
    expect(runVerify([file], () => undefined)).toBe(2);
  });

  it('package does nothing without a key file', () => {
    expect(runPackage(['--version', '1.0.0'], {}, () => undefined)).toBe(2);
  });
});
