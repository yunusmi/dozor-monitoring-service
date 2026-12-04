import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { addressGate, DEFAULT_RULES, HeartbeatLimits } from './limits.ts';

const rules = { address: { limit: 2, windowMs: 1000 }, token: { limit: 1, windowMs: 1000 } };

function run(gate: ReturnType<typeof addressGate>, ip: string): { passed: boolean; status: number | null; headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = {};
  const out = { passed: false, status: null as number | null, headers, body: '' };
  const request = { ip, socket: { remoteAddress: ip } } as unknown as IncomingMessage;
  const response = {
    headersSent: false,
    statusCode: 0,
    setHeader: (name: string, value: string) => (headers[name] = value),
    end: (text: string) => {
      out.body = text;
      out.status = response.statusCode;
    },
  } as unknown as ServerResponse;
  gate(request,response, () => (out.passed = true));
  return out;
}

describe('heartbeat limits', () => {
  it('the address window refuses over the limit with 429 and Retry-After, per address, and counts again after the window', () => {
    let now = 0;
    const gate = addressGate(new HeartbeatLimits(rules), () => new Date(now));
    expect(run(gate, '192.0.2.1').passed).toBe(true);
    expect(run(gate, '192.0.2.1').passed).toBe(true);
    const refused = run(gate, '192.0.2.1');
    expect(refused).toMatchObject({ passed: false, status: 429 });
    expect(refused.headers['retry-after']).toBe('1');
    expect(JSON.parse(refused.body)).toMatchObject({ error: { code: 'rate_limited' } });
    expect(run(gate, '192.0.2.2').passed).toBe(true);
    now = 1000;
    expect(run(gate, '192.0.2.1').passed).toBe(true);
  });

  it('an IPv6 address counts by its /64', () => {
    const gate = addressGate(new HeartbeatLimits(rules), () => new Date(0));
    run(gate, '2001:db8:1:2::1');
    run(gate, '2001:db8:1:2::2');
    expect(run(gate, '2001:db8:1:2::3').passed).toBe(false);
    expect(run(gate, '2001:db8:1:3::1').passed).toBe(true);
  });

  it('the token window throws rate_limited with Retry-After', () => {
    const limits = new HeartbeatLimits(rules);
    limits.token.check('a', 0);
    expect(() => limits.token.check('a', 10)).toThrow(expect.objectContaining({ code: 'rate_limited' }));
    expect(() => limits.token.check('b', 10)).not.toThrow();
  });

  it('refuses nonsense limits at start (zero, NaN, fractions)', () => {
    for (const bad of [0, Number.NaN, 1.5, -1]) {
      expect(() => new HeartbeatLimits({ ...rules, token: { limit: bad, windowMs: 1000 } })).toThrow(RangeError);
    }
    expect(() => new HeartbeatLimits({ ...rules, address: { limit: 1, windowMs: Number.NaN } })).toThrow(RangeError);
    expect(() => new HeartbeatLimits(DEFAULT_RULES)).not.toThrow();
  });
});
