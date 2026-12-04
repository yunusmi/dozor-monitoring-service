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

describe('trustOf', () => {
  it('reads the compiled setting of an Express app, tolerates anything else', () => {
    const fn: TrustProxy = () => true;
    expect(trustOf({ get: (name: string) => (name === 'trust proxy fn' ? fn : undefined) })).toBe(fn);
    expect(trustOf({ get: () => undefined })).toBeUndefined();
    expect(trustOf(null)).toBeUndefined();
    expect(trustOf({})).toBeUndefined();
  });
});
