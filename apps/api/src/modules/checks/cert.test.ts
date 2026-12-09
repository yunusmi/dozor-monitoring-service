import { CertificateReading } from '@dozor/contracts/checks';
import { describe, expect, it } from 'vitest';
import { certOf, type StoredCertParts } from './cert.ts';

const NOW = Date.parse('2026-12-09T12:00:00.000Z');
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
/** The parts of a payload as the worker stores a certificate reading (apps/worker/src/checks/result.ts). */
const stored = (leaf: Record<string, unknown> = {}, tls: unknown = 'TLSv1.3', kind: unknown = 'ssl', chainType: unknown = 'array'): StoredCertParts => ({
  kind,
  chainType,
  leaf: { subject: 'CN=gateway.padelapp.club', issuer: "CN=R11, O=Let's Encrypt, C=US", valid_to: iso(NOW + 75 * DAY + 3_600_000), days_left: 3, self_signed: false, ...leaf },
  tls,
});

describe('certOf: the certificate of a stored SSL result', () => {
  it('reads issuer, expiry and TLS of the server certificate; days left are counted on the clock given, not taken from the payload', () => {
    const cert = certOf(stored(), NOW);
    expect(cert).toEqual({ issuer: "CN=R11, O=Let's Encrypt, C=US", valid_to: iso(NOW + 75 * DAY + 3_600_000), days_left: 75, san: null, tls: 'TLSv1.3' });
    // the contract accepts what is served
    expect(CertificateReading.safeParse(cert).success).toBe(true);
    // a day later, one day less: the stored days_left (3) never shows
    expect(certOf(stored(), NOW + DAY)?.days_left).toBe(74);
  });

  it('whole days rounded down; exactly at a day boundary, and negative once expired', () => {
    expect(certOf(stored({ valid_to: iso(NOW + 10 * DAY) }), NOW)?.days_left).toBe(10);
    expect(certOf(stored({ valid_to: iso(NOW + 10 * DAY - 1) }), NOW)?.days_left).toBe(9);
    expect(certOf(stored({ valid_to: iso(NOW) }), NOW)?.days_left).toBe(0);
    expect(certOf(stored({ valid_to: iso(NOW - 1) }), NOW)?.days_left).toBe(-1);
    expect(certOf(stored({ valid_to: iso(NOW - 3 * DAY) }), NOW)?.days_left).toBe(-3);
  });

  it('names (SAN) when the result stores them; null when it does not (the worker does not yet)', () => {
    expect(certOf(stored({ alt_names: ['gateway.padelapp.club', '*.gateway.padelapp.club'] }), NOW)?.san).toEqual(['gateway.padelapp.club', '*.gateway.padelapp.club']);
    expect(certOf(stored({ alt_names: [] }), NOW)?.san).toEqual([]);
    expect(certOf(stored({ alt_names: null }), NOW)?.san).toBeNull();
    expect(certOf(stored(), NOW)?.san).toBeNull();
  });

  it('an issuer or TLS version that is not said is null; the reading stays', () => {
    expect(certOf(stored({ issuer: '' }), NOW)).toMatchObject({ issuer: null, days_left: 75 });
    expect(certOf(stored({ issuer: '   ' }), NOW)?.issuer).toBeNull();
    expect(certOf(stored({ issuer: null }), NOW)?.issuer).toBeNull();
    expect(certOf(stored({ issuer: undefined }), NOW)?.issuer).toBeNull();
    expect(certOf(stored({}, null), NOW)).toMatchObject({ tls: null, days_left: 75 });
    // the key is absent (SQL NULL reaches the API as null; a stub may leave it undefined)
    expect(certOf({ ...stored(), tls: undefined }, NOW)?.tls).toBeNull();
  });

  it('fails closed: not an SSL result, no chain array, no readable expiry, or a field of the wrong type gives no reading', () => {
    const none: [string, StoredCertParts][] = [
      ['an http payload', stored({}, 'TLSv1.3', 'http')],
      ['no kind', stored({}, 'TLSv1.3', null)],
      ['chain is an object keyed "0"', stored({}, 'TLSv1.3', 'ssl', 'object')],
      ['no chain', stored({}, 'TLSv1.3', 'ssl', null)],
      ['leaf not an object', { kind: 'ssl', chainType: 'array', leaf: 'CN=x', tls: null }],
      ['leaf an array', { kind: 'ssl', chainType: 'array', leaf: [], tls: null }],
      ['leaf missing (empty chain)', { kind: 'ssl', chainType: 'array', leaf: null, tls: null }],
      ['valid_to null (unreadable dates)', stored({ valid_to: null })],
      ['valid_to missing', stored({ valid_to: undefined })],
      ['valid_to a number', stored({ valid_to: NOW })],
      ['valid_to without milliseconds', stored({ valid_to: '2027-02-14T00:00:00Z' })],
      ['valid_to a date only', stored({ valid_to: '2027-02-14' })],
      ['valid_to an impossible date', stored({ valid_to: '2027-02-30T00:00:00.000Z' })],
      // a 2-digit X.509 year read as 1950-1969: a readable ISO time the contract (Timestamp, 1970-9999) refuses
      ['valid_to before 1970', stored({ valid_to: '1969-12-31T23:59:59.000Z' })],
      ['valid_to in 1950', stored({ valid_to: '1950-01-01T00:00:00.000Z' })],
      ['san of spaces only', stored({ alt_names: ['  '] })],
      ['valid_to with an offset', stored({ valid_to: '2027-02-14T00:00:00.000+03:00' })],
      ['valid_to text', stored({ valid_to: 'soon' })],
      ['issuer a number', stored({ issuer: 42 })],
      ['issuer an object', stored({ issuer: { CN: 'R11' } })],
      ['issuer too long', stored({ issuer: 'x'.repeat(1001) })],
      ['issuer with a control character', stored({ issuer: 'CN=R11\u0007' })],
      ['tls a number', stored({}, 1.3)],
      ['tls with a space', stored({}, 'TLS 1.3')],
      ['tls too long', stored({}, `TLSv${'1'.repeat(40)}`)],
      ['tls empty', stored({}, '')],
      ['san not a list', stored({ alt_names: 'a.example' })],
      ['san with a number', stored({ alt_names: ['a.example', 7] })],
      ['san with an empty name', stored({ alt_names: [''] })],
      ['san name too long', stored({ alt_names: ['a'.repeat(257)] })],
      ['san too many', stored({ alt_names: Array.from({ length: 51 }, (_, i) => `n${String(i)}.example`) })],
    ];
    for (const [what, parts] of none) expect(certOf(parts, NOW), what).toBeNull();
    // a clock that cannot be read counts nothing
    expect(certOf(stored(), Number.NaN)).toBeNull();
  });

  it('a long issuer within the bound and 50 names are kept as they are', () => {
    const names = Array.from({ length: 50 }, (_, i) => `n${String(i)}.example`);
    const cert = certOf(stored({ issuer: 'x'.repeat(1000), alt_names: names }), NOW);
    expect(cert?.issuer).toHaveLength(1000);
    expect(cert?.san).toEqual(names);
    expect(CertificateReading.safeParse(cert).success).toBe(true);
  });
});
