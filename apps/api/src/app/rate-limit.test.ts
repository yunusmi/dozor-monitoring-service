// The one reading of the client address of a request (T-450): the foundation (bootstrap.ts: the address limit and the in-flight cap)
// and the limits of modules (`requestAddressKey`, `requestIpv6BlockKey`) read it through `requestAddress`.
import { describe, expect, it } from 'vitest';
import { type AddressedRequest, requestAddress, requestAddressKey, requestIpv6BlockKey } from './rate-limit.ts';

/** A request as Express hands it over: `ip` beside the socket address (with TRUSTED_PROXIES, the proxy's). */
const request = (ip: unknown, remoteAddress: string | undefined): AddressedRequest => {
  const value: AddressedRequest & { ip?: unknown } = { socket: { remoteAddress } };
  if (ip !== undefined) value.ip = ip;
  return value;
};
const PROXY = '10.0.0.1';

describe('requestAddress (T-450)', () => {
  it('a non-empty ip of Express wins over the socket address', () => {
    expect(requestAddress(request('203.0.113.7', PROXY))).toBe('203.0.113.7');
    expect(requestAddressKey(request('203.0.113.7', PROXY))).toBe('203.0.113.7');
    expect(requestAddressKey(request('2001:db8:1:2::9', PROXY))).toBe('2001:db8:1:2::/64');
    expect(requestIpv6BlockKey(request('2001:db8:1:2::9', PROXY))).toBe('2001:db8:1::/48');
  });

  it('without an ip (a request that did not pass Express) the socket address is the client', () => {
    expect(requestAddress(request(undefined, '198.51.100.4'))).toBe('198.51.100.4');
    expect(requestAddressKey(request(undefined, '::ffff:198.51.100.4'))).toBe('198.51.100.4');
    expect(requestAddressKey(request(undefined, undefined))).toBe('unknown');
  });

  it('an empty ip names no client: the socket address, as without one (the foundation made it the key unknown before)', () => {
    expect(requestAddress(request('', PROXY))).toBe(PROXY);
    expect(requestAddressKey(request('', PROXY))).toBe(PROXY);
    expect(requestAddressKey(request('', '2001:db8:9:9::1'))).toBe('2001:db8:9:9::/64');
    expect(requestIpv6BlockKey(request('', '2001:db8:9:9::1'))).toBe('2001:db8:9::/48');
    expect(requestAddressKey(request('', undefined))).toBe('unknown');
  });

  it('an ip that is not a string is ignored: the socket address', () => {
    expect(requestAddress(request(42, '198.51.100.5'))).toBe('198.51.100.5');
    expect(requestAddress(request(null, '198.51.100.5'))).toBe('198.51.100.5');
  });
});
