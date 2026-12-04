// A `ca_cert` secret is read as certificates ONCE, when it is saved: the runs of the checkers (caSecretState of
// @dozor/checkers/data-shared, the strictest of their readers) then never meet a bundle they cannot use. The same reading gives the
// expiry that the API shows (BUSINESS_LOGIC 8: a warning 30 days before a CA expires).
import { X509Certificate } from 'node:crypto';
import { caSecretState } from '@dozor/checkers/data-shared';

// The armour of a certificate, put together so that no source line looks like one (as in the checkers).
const DASHES = '-'.repeat(5);
const BEGIN = `${DASHES}BEGIN CERTIFICATE${DASHES}`;
const END = `${DASHES}END CERTIFICATE${DASHES}`;

export type CaReading = { readonly ok: true; readonly expiresAt: Date } | { readonly ok: false };

/**
 * One or more PEM certificates and nothing but white space around them, each block read by X509Certificate. The answer is the
 * earliest end of validity of the bundle: the day the first certificate of it stops working. Never throws, never quotes the text.
 */
export function readCaBundle(value: string): CaReading {
  if (caSecretState(value) !== 'ok') return { ok: false };
  let earliest: number | null = null;
  let at = 0;
  for (;;) {
    const begin = value.indexOf(BEGIN, at);
    if (begin < 0) break;
    const end = value.indexOf(END, begin);
    if (end < 0) return { ok: false };
    at = end + END.length;
    let validTo: number;
    try {
      validTo = new X509Certificate(value.slice(begin, at)).validToDate.getTime();
    } catch {
      return { ok: false };
    }
    if (!Number.isFinite(validTo)) return { ok: false };
    earliest = earliest === null ? validTo : Math.min(earliest, validTo);
  }
  return earliest === null ? { ok: false } : { ok: true, expiresAt: new Date(earliest) };
}

/** The earliest of several expiries (the values of several environments), or null. */
export function earliestExpiry(dates: readonly (Date | null)[]): Date | null {
  let earliest: Date | null = null;
  for (const date of dates) if (date !== null && (earliest === null || date.getTime() < earliest.getTime())) earliest = date;
  return earliest;
}
