import type { DnsQuery, DnsTransport } from '@dozor/checkers/cloud';
import { describe, expect, it } from 'vitest';
import { CloudGate } from './network.ts';
import { CLOUD_NETWORK } from './rules.ts';

const never = new AbortController().signal;

function dns(answers: Partial<Record<'A' | 'AAAA', readonly string[] | string>>): DnsTransport {
  return {
    query: ({ type }: DnsQuery) => {
      const answer = answers[type as 'A' | 'AAAA'];
      if (answer === undefined) return Promise.reject(Object.assign(new Error('no data'), { code: 'ENODATA' }));
      if (typeof answer === 'string') return Promise.reject(Object.assign(new Error('resolver'), { code: answer }));
      return Promise.resolve(answer);
    },
  };
}

describe('CloudGate', () => {
  it('gives a public address of a name', async () => {
    await expect(new CloudGate(CLOUD_NETWORK, dns({ A: ['93.184.215.14'] })).decide('example.com', 5432, never)).resolves.toEqual({
      ok: true,
      address: '93.184.215.14',
    });
  });

  it('a name with any private address looks like a name that does not exist (hidden)', async () => {
    const gate = new CloudGate(CLOUD_NETWORK, dns({ A: ['93.184.215.14', '10.0.0.5'] }));
    await expect(gate.decide('db.example.com', 5432, never)).resolves.toEqual({ ok: false, reason: 'not_found' });
    const shown = new CloudGate({ ...CLOUD_NETWORK, hideForbiddenNames: false }, dns({ AAAA: ['::1'] }));
    await expect(shown.decide('db.example.com', 5432, never)).resolves.toEqual({ ok: false, reason: 'denied' });
  });

  it('refuses private, loopback and metadata literals', async () => {
    const gate = new CloudGate(CLOUD_NETWORK, dns({}));
    for (const host of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '[::1]', '192.168.0.1', '[::ffff:10.0.0.1]', '[fc00::1]', '[fd12:3456::1]', '[fe80::1]', '0.0.0.0', '[::]', '10.0.0.1.']) {
      await expect(gate.decide(host, 6379, never)).resolves.toEqual({ ok: false, reason: 'denied' });
    }
  });

  it('a name with a trailing dot is the same name', async () => {
    await expect(new CloudGate(CLOUD_NETWORK, dns({ A: ['93.184.215.14'] })).decide('example.com.', 443, never)).resolves.toEqual({ ok: true, address: '93.184.215.14' });
    await expect(new CloudGate(CLOUD_NETWORK, dns({ AAAA: ['fc00::1'] })).decide('db.example.com.', 443, never)).resolves.toEqual({ ok: false, reason: 'not_found' });
  });

  it('tells a missing name from a broken resolver', async () => {
    await expect(new CloudGate(CLOUD_NETWORK, dns({})).decide('nothing.example', 1, never)).resolves.toEqual({ ok: false, reason: 'not_found' });
    await expect(new CloudGate(CLOUD_NETWORK, dns({ A: 'ETIMEOUT', AAAA: 'ETIMEOUT' })).decide('x.example', 1, never)).resolves.toEqual({
      ok: false,
      reason: 'resolver_broken',
    });
  });
});
