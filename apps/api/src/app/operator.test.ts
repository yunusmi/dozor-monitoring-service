import { describe, expect, it } from 'vitest';
import { operatorPeerAllowed } from './operator.ts';

describe('operator API ingress', () => {
  const prod = { NODE_ENV: 'production', OPERATOR_PROXY_IP: '172.29.73.12' };
  it('pins the private admin proxy on both IPv4 and dual-stack listeners', () => {
    expect(operatorPeerAllowed('172.29.73.12', prod)).toBe(true);
    expect(operatorPeerAllowed('::ffff:172.29.73.12', prod)).toBe(true);
    for (const ip of ['172.29.73.10', '::ffff:172.29.73.20', '127.0.0.1', '::1', undefined]) {
      expect(operatorPeerAllowed(ip, prod)).toBe(false);
    }
  });
  it('keeps production closed when the proxy is absent or malformed', () => {
    for (const value of [undefined, '', '*', '127.0.0.1/32', 'garbage']) {
      expect(operatorPeerAllowed('127.0.0.1', { NODE_ENV: 'production', OPERATOR_PROXY_IP: value })).toBe(false);
    }
  });
  it('limits the source checkout to the local development listener', () => {
    expect(operatorPeerAllowed('127.0.0.1', {})).toBe(true);
    expect(operatorPeerAllowed('::1', {})).toBe(true);
    expect(operatorPeerAllowed('10.0.0.1', {})).toBe(false);
  });
});
