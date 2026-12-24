import { describe, expect, it } from 'vitest';
import type { AddressedRequest } from '../../app/rate-limit.ts';
import { creationAddress, recordCreationAddress } from './signup-address.ts';

const ORG = '01900000-0000-7000-8000-0000000000a1';

/** A request as Express hands it over: `ip` (TRUSTED_PROXIES followed) when it passed Express, and the socket. */
const request = (ip: unknown, remote?: string): AddressedRequest => {
  const value: AddressedRequest & { ip?: unknown } = { socket: { remoteAddress: remote } };
  if (ip !== undefined) value.ip = ip;
  return value;
};

describe('creationAddress (T-461)', () => {
  it('keeps the full address: IPv4 as it is, IPv6 in its canonical form, never its /64', () => {
    expect(creationAddress(request('203.0.113.7'))).toBe('203.0.113.7');
    expect(creationAddress(request('2001:db8:1:2:aaaa::7'))).toBe('2001:db8:1:2:aaaa::7');
    expect(creationAddress(request('2001:DB8:0:0:0:0:0:1'))).toBe('2001:db8::1');
    expect(creationAddress(request('::1'))).toBe('::1');
    // IPv4-compatible (not mapped) stays IPv6: the CHECK only refuses ::ffff:0:0/96
    expect(creationAddress(request('::1.2.3.4'))).toBe('::102:304');
  });

  it('stores an IPv4-mapped IPv6 address of any spelling as IPv4 (the CHECK refuses the mapped form)', () => {
    for (const mapped of ['::ffff:198.51.100.7', '::FFFF:198.51.100.7', '0:0:0:0:0:ffff:198.51.100.7', '::ffff:c633:6407', '0:0:0:0:0:FFFF:C633:6407']) {
      expect(creationAddress(request(mapped)), mapped).toBe('198.51.100.7');
    }
    expect(creationAddress(request('::ffff:0:0'))).toBe('0.0.0.0');
    expect(creationAddress(request('::ffff:ffff:ffff'))).toBe('255.255.255.255');
  });

  it('drops the zone id of an IPv6 address (inet refuses it), and refuses one after an IPv4 address', () => {
    expect(creationAddress(request('fe80::1%eth0'))).toBe('fe80::1');
    expect(creationAddress(request('fe80::1%'))).toBe('fe80::1');
    expect(creationAddress(request('::ffff:1.2.3.4%eth0'))).toBe('1.2.3.4');
    expect(creationAddress(request('203.0.113.7%eth0'))).toBeNull();
    expect(creationAddress(request('%eth0'))).toBeNull();
  });

  it('reads the address the foundation sees: Express ip first, the socket only without one (or with an empty one)', () => {
    expect(creationAddress(request('203.0.113.7', '10.0.0.1'))).toBe('203.0.113.7');
    expect(creationAddress(request(undefined, '10.0.0.1'))).toBe('10.0.0.1');
    expect(creationAddress(request('', '10.0.0.1'))).toBe('10.0.0.1');
    expect(creationAddress(request(42, '::ffff:10.0.0.1'))).toBe('10.0.0.1');
  });

  it('gives null for a request that names no address that can be stored', () => {
    for (const bad of ['not an address', 'unknown', '203.0.113', '203.0.113.256', '01.2.3.4', '2001:db8::/64', '203.0.113.7/32', '[::1]', ' 203.0.113.7', `${'1'.repeat(101)}`, `2001:db8::1%${'x'.repeat(90)}`]) {
      expect(creationAddress(request(bad)), bad).toBeNull();
    }
    expect(creationAddress(request(undefined, undefined))).toBeNull();
    expect(creationAddress(request('', ''))).toBeNull();
    expect(creationAddress(request('', undefined))).toBeNull();
  });
});

describe('recordCreationAddress (T-461)', () => {
  function scope() {
    const statements: { sql: string; values: readonly unknown[] | undefined }[] = [];
    return {
      statements,
      orgId: ORG,
      query: (sql: string, values?: readonly unknown[]) => {
        statements.push({ sql, values });
        return Promise.resolve([]);
      },
    };
  }
  function logger() {
    const lines: { event: string; fields: Readonly<Record<string, unknown>> | undefined }[] = [];
    return { lines, warn: (event: string, fields?: Readonly<Record<string, unknown>>) => void lines.push({ event, fields }) };
  }

  it('inserts the address in the scope it is given (the transaction that creates the company)', async () => {
    const s = scope();
    const log = logger();
    expect(await recordCreationAddress(s, request('::ffff:198.51.100.7'), log)).toBe(true);
    expect(s.statements).toEqual([{ sql: 'INSERT INTO org_signups (org_id, ip) VALUES ($1, $2::inet)', values: [ORG, '198.51.100.7'] }]);
    expect(log.lines).toEqual([]);
  });

  it('writes nothing for a request without a usable address and logs the company only, never the address', async () => {
    for (const bad of [request('not-an-address'), request(undefined, undefined), request('203.0.113.7%eth0')]) {
      const s = scope();
      const log = logger();
      expect(await recordCreationAddress(s, bad, log)).toBe(false);
      expect(s.statements).toEqual([]);
      expect(log.lines).toEqual([{ event: 'orgs.signup_address_unknown', fields: { orgId: ORG } }]);
      expect(JSON.stringify(log.lines)).not.toMatch(/not-an-address|203\.0\.113|eth0/);
    }
  });

  it('lets a database error go through (the company is not created without its row when a row was due)', async () => {
    const failing = { orgId: ORG, query: () => Promise.reject(new Error('unique_violation')) };
    await expect(recordCreationAddress(failing, request('203.0.113.7'), logger())).rejects.toThrow('unique_violation');
  });
});
