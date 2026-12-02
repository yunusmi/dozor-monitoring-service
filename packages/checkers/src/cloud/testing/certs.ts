// Certificates for local test servers, made at run time: no fixtures, no keys in the repository, no packages.
import { type KeyObject, generateKeyPairSync, sign } from 'node:crypto';

const SEQUENCE = 0x30;
const SET = 0x31;

function der(tag: number, ...parts: readonly Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const hex = body.length.toString(16);
  const length = Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, 'hex');
  return Buffer.concat([Buffer.from([tag, 0x80 | length.length]), length, body]);
}

function oid(text: string): Buffer {
  const [first = 0, second = 0, ...rest] = text.split('.').map(Number);
  const bytes = rest.flatMap((value) => {
    const out = [value & 0x7f];
    for (let left = value >> 7; left > 0; left >>= 7) out.unshift((left & 0x7f) | 0x80);
    return out;
  });
  return der(0x06, Buffer.from([first * 40 + second, ...bytes]));
}

const ascii = (text: string): Buffer => Buffer.from(text, 'latin1');
const distinguishedName = (cn: string): Buffer => der(SEQUENCE, der(SET, der(SEQUENCE, oid('2.5.4.3'), der(0x0c, Buffer.from(cn, 'utf8')))));

function time(ms: number): Buffer {
  const digits = new Date(ms).toISOString().replace(/\D/g, '').slice(0, 14);
  return new Date(ms).getUTCFullYear() < 2050 ? der(0x17, ascii(`${digits.slice(2)}Z`)) : der(0x18, ascii(`${digits}Z`));
}

const SIGNATURE_ALGORITHM = der(SEQUENCE, oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256

const pem = (body: Buffer): string =>
  `-----BEGIN CERTIFICATE-----\n${(body.toString('base64').match(/.{1,64}/g) ?? []).join('\n')}\n-----END CERTIFICATE-----\n`;

export interface TestCertificate {
  readonly cn: string;
  readonly cert: string;
  readonly key: string;
  readonly privateKey: KeyObject;
}

export interface TestCertificateOptions {
  readonly cn: string;
  readonly dns?: readonly string[];
  readonly ips?: readonly (readonly [number, number, number, number])[];
  readonly notBefore: number;
  readonly notAfter: number;
  readonly ca?: boolean;
  // absent: self-signed
  readonly issuer?: TestCertificate;
}

let serial = 1;

export function makeCertificate(options: TestCertificateOptions): TestCertificate {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  serial += 1;
  const extension = (id: string, critical: boolean, value: Buffer): Buffer =>
    der(SEQUENCE, oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), der(0x04, value));
  const names = [
    ...(options.dns ?? []).map((name) => der(0x82, ascii(name))),
    ...(options.ips ?? []).map((ip) => der(0x87, Buffer.from(ip))),
  ];
  const extensions = [
    extension('2.5.29.19', true, options.ca === true ? der(SEQUENCE, der(0x01, Buffer.from([0xff]))) : der(SEQUENCE)),
    ...(names.length > 0 ? [extension('2.5.29.17', false, der(SEQUENCE, ...names))] : []),
  ];
  const tbs = der(
    SEQUENCE,
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([0x01, serial >> 8, serial & 0xff])),
    SIGNATURE_ALGORITHM,
    distinguishedName(options.issuer?.cn ?? options.cn),
    der(SEQUENCE, time(options.notBefore), time(options.notAfter)),
    distinguishedName(options.cn),
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, der(SEQUENCE, ...extensions)),
  );
  const signature = sign('sha256', tbs, options.issuer?.privateKey ?? privateKey);
  const cert = der(SEQUENCE, tbs, SIGNATURE_ALGORITHM, der(0x03, Buffer.from([0]), signature));
  return { cn: options.cn, cert: pem(cert), key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), privateKey };
}

export const DAY_MS = 86_400_000;

export interface TestPki {
  readonly root: TestCertificate;
  readonly issue: (options: Partial<TestCertificateOptions>) => TestCertificate;
}

export function makePki(nowMs: number, rootName = 'Dozor Test Root'): TestPki {
  const root = makeCertificate({ cn: rootName, notBefore: nowMs - DAY_MS, notAfter: nowMs + 3650 * DAY_MS, ca: true });
  return {
    root,
    issue: (options) =>
      makeCertificate({ cn: 'leaf', dns: ['www.example.com'], notBefore: nowMs - DAY_MS, notAfter: nowMs + 90 * DAY_MS, issuer: root, ...options }),
  };
}
