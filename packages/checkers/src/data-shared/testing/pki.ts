// Test code. A throwaway certificate authority and server certificates, generated in the memory of the test process: no key is
// ever written to a file or kept in the sources. node:crypto cannot issue certificates, so this is the smallest DER encoder that
// can: X.509 v3, EC P-256 keys, ECDSA with SHA-256, a common name, basicConstraints and subjectAltName (DNS names, IPv4
// addresses or raw entries for malformed ones). It is an encoder only, covers nothing else of X.509 and must never be used by
// product code.
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

function tlv(tag: number, ...parts: readonly Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const size = body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}

const sequence = (...parts: readonly Buffer[]): Buffer => tlv(0x30, ...parts);
const integer = (bytes: Buffer): Buffer => tlv(0x02, bytes);
const oid = (hex: string): Buffer => tlv(0x06, Buffer.from(hex, 'hex'));
const utf8 = (text: string): Buffer => tlv(0x0c, Buffer.from(text, 'utf8'));
const bits = (body: Buffer): Buffer => tlv(0x03, Buffer.from([0]), body);
const octets = (body: Buffer): Buffer => tlv(0x04, body);
const TRUE = Buffer.from([0x01, 0x01, 0xff]);

const ECDSA_SHA256 = sequence(oid('2a8648ce3d040302'));
const commonName = (name: string): Buffer => sequence(tlv(0x31, sequence(oid('550403'), utf8(name))));

function generalizedTime(at: Date): Buffer {
  return tlv(0x18, Buffer.from(`${at.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`, 'latin1'));
}

export interface Subject {
  readonly name: string;
  readonly dns?: readonly string[];
  readonly ips?: readonly string[];
  // Entries of subjectAltName as raw DER, for malformed certificates.
  readonly rawAltNames?: readonly Buffer[];
  readonly notBefore?: Date;
  readonly notAfter?: Date;
}

export interface Issued {
  readonly certPem: string;
  // PEM text for tls.createServer; exists only in memory.
  readonly keyPem: string;
}

export interface Authority {
  readonly certPem: string;
  issue(subject: Subject): Issued;
}

const DAY = 24 * 60 * 60_000;

// The armour is put together from parts: no source line may look like a key or a certificate.
function armour(label: string, der: Buffer): string {
  const dashes = '-'.repeat(5);
  return `${dashes}BEGIN ${label}${dashes}\n${(der.toString('base64').match(/.{1,64}/g) ?? []).join('\n')}\n${dashes}END ${label}${dashes}\n`;
}

function certificate(issuer: string, issuerKey: KeyObject, subject: Subject, subjectKey: KeyObject, ca: boolean): string {
  const altNames = [
    ...(subject.dns ?? []).map((name) => tlv(0x82, Buffer.from(name, 'latin1'))),
    ...(subject.ips ?? []).map((ip) => tlv(0x87, Buffer.from(ip.split('.').map(Number)))),
    ...(subject.rawAltNames ?? []),
  ];
  const extensions = [
    sequence(oid('551d13'), TRUE, octets(ca ? sequence(TRUE) : sequence())),
    ...(altNames.length > 0 ? [sequence(oid('551d11'), octets(sequence(...altNames)))] : []),
  ];
  const now = Date.now();
  const tbs = sequence(
    tlv(0xa0, integer(Buffer.from([2]))),
    integer(Buffer.concat([Buffer.from([0x01]), randomBytes(8)])),
    ECDSA_SHA256,
    commonName(issuer),
    sequence(generalizedTime(subject.notBefore ?? new Date(now - DAY)), generalizedTime(subject.notAfter ?? new Date(now + DAY))),
    commonName(subject.name),
    subjectKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, sequence(...extensions)),
  );
  return armour('CERTIFICATE', sequence(tbs, ECDSA_SHA256, bits(sign('sha256', tbs, issuerKey))));
}

export function createAuthority(name = 'Dozor test authority'): Authority {
  const ca = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    certPem: certificate(name, ca.privateKey, { name }, ca.publicKey, true),
    issue: (subject) => {
      const own = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      return {
        certPem: certificate(name, ca.privateKey, subject, own.publicKey, false),
        keyPem: own.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      };
    },
  };
}

export interface TestPki {
  readonly ca: string;
  readonly otherCa: string;
  // Valid for localhost and 127.0.0.1.
  readonly server: Issued;
  readonly authority: Authority;
}

let shared: TestPki | null = null;

// One set per test process: key generation is the slow part.
export function testPki(): TestPki {
  if (shared === null) {
    const authority = createAuthority();
    shared = {
      ca: authority.certPem,
      otherCa: createAuthority('Another authority').certPem,
      server: authority.issue({ name: 'localhost', dns: ['localhost'], ips: ['127.0.0.1'] }),
      authority,
    };
  }
  return shared;
}
