// K4 (T-350): the certificate an SSL result saw, read from the payload the worker stored with it (apps/worker/src/checks/result.ts,
// `certificate` reading; the agent's apps/agent/src/results/map.ts writes the same shape):
//   payload.kind              'ssl'
//   payload.details.tls_version  string | null           (the TLS library's name, `TLSv1.3`)
//   payload.details.chain     [{subject, issuer, valid_to, days_left, self_signed}, ...]  (0: the server's own certificate)
// The worker does not store the subject alternative names (the checker reads them, `altNames`, the payload leaves them out): `san` is
// read from `chain[0].alt_names` (an array of names, the snake case of the other keys) and is null while no worker writes it.
// Fails closed: a payload that is not of an SSL result, a chain that is not an array, a server certificate without a readable
// `valid_to`, or a field of the wrong type gives NO reading (null), never a partial or invented one. The days left are counted here
// on the clock given (the API's request clock) with core's rule, not taken from the stored days (they were counted when it ran).
import { sslDaysLeft } from '@dozor/core/checks';
import { CertificateReading, MAX_CERT_SAN } from '@dozor/contracts/checks';
import type { z } from 'zod';

export type Cert = z.output<typeof CertificateReading>;

/** The parts of a stored payload the read selects (results.ts): only these leave the database. */
export interface StoredCertParts {
  /** `payload->'kind'`. */
  readonly kind: unknown;
  /** `jsonb_typeof(payload #> '{details,chain}')`: 'array' for a stored chain. */
  readonly chainType: unknown;
  /** `payload #> '{details,chain,0}'`: the server's certificate. */
  readonly leaf: unknown;
  /** `payload #> '{details,tls_version}'`; undefined (SQL NULL) when absent. */
  readonly tls: unknown;
}

/** What the worker writes for `valid_to`: `Date#toISOString()` of a readable date. */
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_ISSUER = 1000;
const MAX_NAME = 256;
const MAX_TLS = 32;
/** The names TLS libraries give a protocol (`TLSv1.3`, `TLSv1`, `SSLv3`): letters, digits, dots, no spaces or controls. */
const TLS_NAME = /^[A-Za-z0-9.]+$/;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A JSON null that pg returns as null, or a key that is absent. */
const absent = (v: unknown): v is null | undefined => v === null || v === undefined;
/** Has no control characters (the worker cleans NUL only): such a text is not a name a person reads. */
function printable(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function validToOf(value: unknown): { readonly iso: string; readonly ms: number } | null {
  if (typeof value !== 'string' || !ISO_MS.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) return null;
  return { iso: value, ms };
}

/** `undefined`: malformed (no reading at all); null: not said. */
function issuerOf(value: unknown): string | null | undefined {
  if (absent(value)) return null;
  if (typeof value !== 'string' || value.length > MAX_ISSUER || !printable(value)) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function tlsOf(value: unknown): string | null | undefined {
  if (absent(value)) return null;
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_TLS || !TLS_NAME.test(value)) return undefined;
  return value;
}

function sanOf(value: unknown): string[] | null | undefined {
  if (absent(value)) return null;
  if (!Array.isArray(value) || value.length > MAX_CERT_SAN) return undefined;
  const names: string[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'string' || item.length < 1 || item.length > MAX_NAME || !printable(item)) return undefined;
    names.push(item);
  }
  return names;
}

/** The certificate of one stored SSL result, or null when its details do not hold a readable one. */
export function certOf(parts: StoredCertParts, nowMs: number): Cert | null {
  if (parts.kind !== 'ssl' || parts.chainType !== 'array' || !isRecord(parts.leaf) || !Number.isFinite(nowMs)) return null;
  const leaf = parts.leaf;
  const validTo = validToOf(leaf['valid_to']);
  const issuer = issuerOf(leaf['issuer']);
  const tls = tlsOf(parts.tls);
  const san = sanOf(leaf['alt_names']);
  if (validTo === null || issuer === undefined || tls === undefined || san === undefined) return null;
  const daysLeft = sslDaysLeft(validTo.ms, nowMs);
  if (!Number.isSafeInteger(daysLeft)) return null;
  const reading: Cert = { issuer, valid_to: validTo.iso, days_left: daysLeft, san, tls };
  // The last word is the contract's: a reading it would refuse (a 2-digit X.509 year read as 1950-1969, a name of spaces only) is no
  // reading. Otherwise the response check of the API would answer 500 for the whole page.
  return CertificateReading.safeParse(reading).success ? reading : null;
}
