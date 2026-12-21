import express from 'express';
import { describe, expect, it } from 'vitest';
import { trustOf, upgradeAddress, type TrustProxy } from './address.ts';

const req = (remote: string | undefined, xff?: string) =>
  ({ socket: { remoteAddress: remote }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } }) as unknown as Parameters<typeof upgradeAddress>[0];
const trusting = (...proxies: string[]): TrustProxy => (address) => proxies.includes(address);

describe('upgradeAddress', () => {
  it('without a trust function the header is never read', () => {
    expect(upgradeAddress(req('10.0.0.1', '1.2.3.4'), undefined)).toBe('10.0.0.1');
  });
  it('a socket that is not a trusted proxy is the client', () => {
    expect(upgradeAddress(req('10.0.0.9', '1.2.3.4'), trusting('10.0.0.1'))).toBe('10.0.0.9');
  });
  it('a trusted proxy: the nearest address that is not a proxy', () => {
    expect(upgradeAddress(req('10.0.0.1', '1.2.3.4'), trusting('10.0.0.1'))).toBe('1.2.3.4');
    expect(upgradeAddress(req('10.0.0.1', '6.6.6.6, 1.2.3.4, 10.0.0.2'), trusting('10.0.0.1', '10.0.0.2'))).toBe('1.2.3.4');
  });
  it('all trusted or no header: the last address of the chain', () => {
    expect(upgradeAddress(req('10.0.0.1'), trusting('10.0.0.1'))).toBe('10.0.0.1');
    expect(upgradeAddress(req('10.0.0.1', '10.0.0.2'), trusting('10.0.0.1', '10.0.0.2'))).toBe('10.0.0.2');
  });
  it('no socket address', () => {
    expect(upgradeAddress(req(undefined, '1.2.3.4'), trusting('x'))).toBeUndefined();
  });
});

describe('upgradeAddress, other shapes', () => {
  it('IPv6 and IPv4-mapped addresses are returned as they are', () => {
    expect(upgradeAddress(req('::ffff:10.0.0.1', '2001:db8::1'), trusting('::ffff:10.0.0.1'))).toBe('2001:db8::1');
    expect(upgradeAddress(req('2001:db8::5'), trusting('2001:db8::5'))).toBe('2001:db8::5');
    expect(upgradeAddress(req('10.0.0.1', '::ffff:1.2.3.4'), trusting('10.0.0.1'))).toBe('::ffff:1.2.3.4');
  });
  it('an empty or garbage header', () => {
    expect(upgradeAddress(req('10.0.0.1', ''), trusting('10.0.0.1'))).toBe('10.0.0.1');
    expect(upgradeAddress(req('10.0.0.1', ' , ,'), trusting('10.0.0.1'))).toBe('10.0.0.1');
    expect(upgradeAddress(req('10.0.0.1', 'not-an-address'), trusting('10.0.0.1'))).toBe('not-an-address');
  });
  it('passes the hop index to trust', () => {
    const seen: [string, number][] = [];
    const trust: TrustProxy = (address, index) => {
      seen.push([address, index]);
      return true;
    };
    upgradeAddress(req('10.0.0.1', '1.1.1.1, 2.2.2.2'), trust);
    expect(seen).toEqual([['10.0.0.1', 0], ['2.2.2.2', 1]]);
  });
});

describe('trustOf', () => {
  it('reads the compiled setting of an Express app, tolerates anything else', () => {
    const fn: TrustProxy = () => true;
    expect(trustOf({ get: (name: string) => (name === 'trust proxy fn' ? fn : undefined) })).toBe(fn);
    expect(trustOf({ get: () => undefined })).toBeUndefined();
    expect(trustOf(null)).toBeUndefined();
    expect(trustOf({})).toBeUndefined();
    expect(trustOf(() => undefined)).toBeUndefined();
  });

  it('reads a real Express app, which is a function: the forwarded client behind a listed proxy, the peer otherwise', () => {
    const app = express();
    app.set('trust proxy', ['10.0.0.1']);
    expect(typeof app).toBe('function');
    const trust = trustOf(app);
    expect(trust).toBeTypeOf('function');
    expect(trust).toBe(app.get('trust proxy fn'));
    expect(upgradeAddress(req('10.0.0.1', '6.6.6.6, 1.2.3.4'), trust)).toBe('1.2.3.4');
    expect(upgradeAddress(req('10.0.0.9', '1.2.3.4'), trust)).toBe('10.0.0.9');
  });
});
