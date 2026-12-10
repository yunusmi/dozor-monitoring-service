// T-272: the look of a status page's custom domain and the look of a domain share ONE gate and ONE kind of caps per process, so a
// company cannot double its looks by alternating POST /status-pages/{id}/verify-domain and POST /domains/{id}/verify.
import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants.js';
import type { Type } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { PROBE_GATE, ProbeGate, VERIFY_GATE } from '../domains/gate.ts';
import { apiModule as domainsApi, domainsModule } from '../domains/module.ts';
import { VERIFY_CAPS, VERIFY_CAPS_OF } from '../domains/policy.ts';
import type { DomainVerifier } from '../domains/verifier.ts';
import { apiModule as statusApi, statusModule } from './module.ts';

const stub: DomainVerifier = { verify: () => Promise.resolve('not_found') };

/** The value a Nest module provides for `token` (a `useValue` provider), or undefined. */
function provided(module: Type<unknown>, token: symbol): unknown {
  const providers: unknown = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, module);
  if (!Array.isArray(providers)) return undefined;
  const entries: readonly unknown[] = providers;
  for (const entry of entries) {
    if (typeof entry === 'object' && entry !== null && 'provide' in entry && entry.provide === token && 'useValue' in entry) return entry.useValue;
  }
  return undefined;
}

describe('one probe gate for both routes (T-272)', () => {
  it('the running API: the domains and the status modules are given the same gate and the same caps', () => {
    const domainsGate = provided(domainsApi.module, PROBE_GATE);
    expect(domainsGate).toBeInstanceOf(ProbeGate);
    expect(domainsGate).toBe(VERIFY_GATE);
    expect(provided(statusApi.module, PROBE_GATE)).toBe(domainsGate);
    expect(provided(domainsApi.module, VERIFY_CAPS_OF)).toBe(VERIFY_CAPS);
    expect(provided(statusApi.module, VERIFY_CAPS_OF)).toBe(VERIFY_CAPS);
  });

  it('a module built without a gate takes the shared one; a gate passed in (tests) is used as given', () => {
    expect(provided(domainsModule(stub), PROBE_GATE)).toBe(VERIFY_GATE);
    expect(provided(statusModule(stub), PROBE_GATE)).toBe(VERIFY_GATE);
    const own = new ProbeGate({ cooldownSeconds: 0, onProofGone: 'keep', probesAtOnce: 1, probesAtOncePerCompany: 1, probesPerMinutePerCompany: 1 }, 1_000);
    expect(provided(statusModule(stub, own), PROBE_GATE)).toBe(own);
    expect(provided(domainsModule(stub, own), PROBE_GATE)).toBe(own);
  });

  it('the shared gate counts a look of either route against the same company budget', async () => {
    const shared = new ProbeGate({ cooldownSeconds: 30, onProofGone: 'revoke', probesAtOnce: 2, probesAtOncePerCompany: 1, probesPerMinutePerCompany: 2 }, 5_000);
    const domains = provided(domainsModule(stub, shared), PROBE_GATE);
    const status = provided(statusModule(stub, shared), PROBE_GATE);
    if (!(domains instanceof ProbeGate) || !(status instanceof ProbeGate)) throw new Error('no gate provided');
    const at = new Date(Date.UTC(2026, 11, 10, 12, 0, 0));
    const org = '01900000-0000-7000-8000-000000000001';
    await domains.run(org, at, (slot) => Promise.resolve(slot.claim('a.example.com')));
    await status.run(org, at, (slot) => Promise.resolve(slot.claim('b.example.com')));
    // The third look of the minute is refused whichever route asks; the name looked at through the other route is in its cooldown.
    await expect(domains.run(org, at, (slot) => Promise.resolve(slot.claim('c.example.com')))).rejects.toMatchObject({ code: 'rate_limited' });
    const later = new Date(at.getTime() + 61_000);
    await expect(domains.run(org, later, (slot) => Promise.resolve(slot.claim('c.example.com')))).resolves.toBeUndefined();
    await expect(status.run(org, new Date(at.getTime() + 62_000), (slot) => Promise.resolve(slot.claim('b.example.com')))).resolves.toBeUndefined();
    // While a look of the company holds its slot in one route, the other route is refused at once.
    let release: () => void = () => undefined;
    const held = status.run(org, new Date(at.getTime() + 200_000), () => new Promise<void>((resolve) => (release = resolve)));
    await expect(domains.run(org, new Date(at.getTime() + 200_000), () => Promise.resolve())).rejects.toMatchObject({ code: 'rate_limited' });
    release();
    await held;
  });
});
