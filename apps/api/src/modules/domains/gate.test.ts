// The per-process gate of domain look-ups (gate.ts): refusals are immediate 429s with Retry-After, never a queue; and the positive
// file look-up end to end through a real TLS server (fake DNS and dialer, a test root as trust).
import { createServer, type Server } from 'node:https';
import { connect } from 'node:net';
import type { Dialer, DnsTransport } from '@dozor/checkers/cloud';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makePki } from '../../../../../packages/checkers/src/cloud/testing/certs.ts';
import { ApiError } from '../../app/index.ts';
import { expectedValue, FILE_PATH } from './challenge.ts';
import { ProbeGate } from './gate.ts';
import { VERIFY_POLICY, type VerifyPolicy } from './policy.ts';
import { ProbeDomainVerifier } from './verifier.ts';

const T0 = new Date(Date.UTC(2026, 11, 5, 12, 0, 0));
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
const policy: VerifyPolicy = { ...VERIFY_POLICY, cooldownSeconds: 30, probesAtOnce: 2, probesAtOncePerCompany: 1, probesPerMinutePerCompany: 3 };
const ORG_A = 'org-a';
const ORG_B = 'org-b';
const ORG_C = 'org-c';

async function refusal(promise: Promise<unknown>): Promise<{ code: string; retryAfter: string | undefined }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return { code: error.code, retryAfter: error.headers['retry-after'] };
    throw error;
  }
  throw new Error('expected a refusal');
}

/** A slot held until `release` is called. */
function hold(gate: ProbeGate, orgId: string, now: Date, domain: string): { done: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => (release = resolve));
  const done = gate.run(orgId, now, async (slot) => {
    slot.claim(domain);
    await opened;
  });
  return { done, release };
}

describe('the probe gate', () => {
  it('at most 2 at once in the process and 1 per company; a refusal is immediate with Retry-After of one probe', async () => {
    const gate = new ProbeGate(policy, 5_000);
    const a = hold(gate, ORG_A, T0, 'a.example.com');
    expect(await refusal(gate.run(ORG_A, T0, () => Promise.resolve()))).toEqual({ code: 'rate_limited', retryAfter: '5' });
    const b = hold(gate, ORG_B, T0, 'b.example.com');
    expect(gate.running).toBe(2);
    expect(await refusal(gate.run(ORG_C, T0, () => Promise.resolve()))).toEqual({ code: 'rate_limited', retryAfter: '5' });
    a.release();
    b.release();
    await Promise.all([a.done, b.done]);
    expect(gate.running).toBe(0);
    await expect(gate.run(ORG_C, T0, () => Promise.resolve('ran'))).resolves.toBe('ran');
  });

  it('a slot is given back when the look-up throws', async () => {
    const gate = new ProbeGate(policy, 5_000);
    await expect(gate.run(ORG_A, T0, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(gate.running).toBe(0);
    await expect(gate.run(ORG_A, T0, () => Promise.resolve(1))).resolves.toBe(1);
  });

  it('the cooldown of a name survives deleting and creating the domain again; exactly at its end a look passes', async () => {
    const gate = new ProbeGate(policy, 5_000);
    await gate.run(ORG_A, T0, (slot) => Promise.resolve(slot.claim('same.example.com')));
    const again = await refusal(gate.run(ORG_A, at(10), (slot) => Promise.resolve(slot.claim('same.example.com'))));
    expect(again).toEqual({ code: 'rate_limited', retryAfter: '20' });
    // Another company may look at the same name.
    await expect(gate.run(ORG_B, at(10), (slot) => Promise.resolve(slot.claim('same.example.com')))).resolves.toBeUndefined();
    await expect(gate.run(ORG_A, at(30), (slot) => Promise.resolve(slot.claim('same.example.com')))).resolves.toBeUndefined();
  });

  it('at most N looks per minute per company, counted by looks that happened; exactly a minute later one more passes', async () => {
    const gate = new ProbeGate(policy, 5_000);
    for (let i = 0; i < 3; i += 1) await gate.run(ORG_A, at(i), (slot) => Promise.resolve(slot.claim(`d${String(i)}.example.com`)));
    expect(await refusal(gate.run(ORG_A, at(10), () => Promise.resolve()))).toEqual({ code: 'rate_limited', retryAfter: '50' });
    // A refused name does not count as a look.
    await expect(gate.run(ORG_B, at(10), (slot) => Promise.resolve(slot.claim('x.example.com')))).resolves.toBeUndefined();
    await refusal(gate.run(ORG_B, at(11), (slot) => Promise.resolve(slot.claim('x.example.com'))));
    await expect(gate.run(ORG_B, at(12), (slot) => Promise.resolve(slot.claim('y.example.com')))).resolves.toBeUndefined();
    await expect(gate.run(ORG_B, at(13), (slot) => Promise.resolve(slot.claim('z.example.com')))).resolves.toBeUndefined();
    expect((await refusal(gate.run(ORG_B, at(14), () => Promise.resolve()))).code).toBe('rate_limited');
    await expect(gate.run(ORG_A, at(60), (slot) => Promise.resolve(slot.claim('d3.example.com')))).resolves.toBeUndefined();
  });

  it('a clock that went back never frees the rate early', async () => {
    const gate = new ProbeGate(policy, 5_000);
    for (let i = 0; i < 3; i += 1) await gate.run(ORG_A, at(100 + i), (slot) => Promise.resolve(slot.claim(`f${String(i)}.example.com`)));
    expect((await refusal(gate.run(ORG_A, at(0), () => Promise.resolve()))).code).toBe('rate_limited');
  });

  it('invalid limits and times are a programming error', async () => {
    for (const bad of [0, -1, Number.NaN, 1.5]) {
      expect(() => new ProbeGate({ ...policy, probesAtOnce: bad }, 5_000)).toThrow();
      expect(() => new ProbeGate({ ...policy, probesPerMinutePerCompany: bad }, 5_000)).toThrow();
    }
    expect(() => new ProbeGate(policy, 0)).toThrow();
    await expect(new ProbeGate(policy, 5_000).run(ORG_A, new Date(Number.NaN), () => Promise.resolve())).rejects.toThrow();
  });
});

describe('the file look-up end to end (TLS 200 -> checker -> preview -> verified)', () => {
  const CHALLENGE = 'Q'.repeat(43);
  const PUBLIC = '93.184.215.14';
  const pki = makePki(Date.now());
  const leaf = pki.issue({ cn: 'proof.example.com', dns: ['proof.example.com'] });
  let body = `${expectedValue(CHALLENGE)}\n`;
  let status = 200;
  let server: Server;
  let port = 0;
  const dials: { address: string; port: number }[] = [];

  beforeAll(async () => {
    server = createServer({ cert: leaf.cert, key: leaf.key }, (request, response) => {
      if (request.url !== FILE_PATH) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(status, status === 302 ? { location: 'https://elsewhere.example.org/' } : { 'content-type': 'text/plain' }).end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    port = address.port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // The name resolves to a public address (the policy allows it); the dialer takes that address to the local test server.
  const dns: DnsTransport = {
    query: (query) => (query.type === 'A' && query.name === 'proof.example.com' ? Promise.resolve([PUBLIC]) : Promise.reject(Object.assign(new Error('no data'), { code: 'ENODATA' }))),
  };
  const dialer: Dialer = {
    dial: (target) =>
      new Promise((resolve, reject) => {
        dials.push({ address: target.address, port: target.port });
        const socket = connect(port, '127.0.0.1');
        socket.once('connect', () => resolve(socket));
        socket.once('error', reject);
      }),
  };
  const verifier = (): ProbeDomainVerifier => new ProbeDomainVerifier({ timeoutMs: 5_000, denyCidrs: [], dns, dialer, trust: { kind: 'custom', ca: [pki.root.cert] } });
  const request = { domain: 'proof.example.com', method: 'file', challenge: CHALLENGE } as const;

  it('the right file over TLS is verified; it was fetched from the public address on port 443', async () => {
    body = `${expectedValue(CHALLENGE)}\n`;
    status = 200;
    dials.length = 0;
    expect(await verifier().verify(request)).toBe('verified');
    expect(dials).toEqual([{ address: PUBLIC, port: 443 }]);
  });

  it('another content, a redirect, or a certificate of another root are not a proof', async () => {
    body = expectedValue('R'.repeat(43));
    status = 200;
    expect(await verifier().verify(request)).toBe('not_found');
    body = expectedValue(CHALLENGE);
    status = 302;
    expect(await verifier().verify(request)).toBe('not_found');
    status = 200;
    const foreign = makePki(Date.now(), 'Foreign Root');
    const untrusted = new ProbeDomainVerifier({ timeoutMs: 5_000, denyCidrs: [], dns, dialer, trust: { kind: 'custom', ca: [foreign.root.cert] } });
    expect(await untrusted.verify(request)).toBe('unreachable');
  });
});
