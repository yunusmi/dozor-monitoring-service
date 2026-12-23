// NOTIFIER_WEBHOOK_PORTS for the webhook test of the API (T-450): the syntax, bounds, default and messages of the worker
// (apps/worker/src/config.test.ts "refuses malformed schemes, ports and CIDRs by the variable"), and the refusal naming the ports.
import { createNetworkPolicy, NetworkPolicy } from '@dozor/checkers/cloud';
import { describe, expect, it } from 'vitest';
import { WEBHOOK_PORTS_DEFAULT, webhookPortsFromEnv, webhookRefusal } from './webhook-ports.ts';

const ports = (value: string | undefined) => webhookPortsFromEnv({ NOTIFIER_WEBHOOK_PORTS: value });

/** The message a value refuses with, or null. */
function failure(value: string): string | null {
  try {
    ports(value);
  } catch (error) {
    if (error instanceof TypeError) return error.message;
    throw error;
  }
  return null;
}

describe('webhookPortsFromEnv (T-450)', () => {
  it('absent or blank: any port, the default of the worker (CLOUD_POLICY.ports)', () => {
    expect(WEBHOOK_PORTS_DEFAULT).toBe('any');
    expect(webhookPortsFromEnv({})).toBe('any');
    expect(ports('')).toBe('any');
    expect(ports('   ')).toBe('any');
    expect(ports(' any ')).toBe('any');
  });

  it('a list of ports and ranges, as the worker reads it', () => {
    expect(ports('443, 8000-8100')).toEqual([443, [8000, 8100]]);
    expect(ports('443')).toEqual([443]);
    expect(ports('1,65535,8443-8443')).toEqual([1, 65_535, [8443, 8443]]);
    const policy = createNetworkPolicy({ addresses: { kind: 'public_only' }, denyCidrs: [], ports: ports('443, 8000-8100') });
    expect([443, 8000, 8100].map((port) => NetworkPolicy.allowsPort(policy, port))).toEqual([true, true, true]);
    expect([80, 7999, 8101, 8443].map((port) => NetworkPolicy.allowsPort(policy, port))).toEqual([false, false, false, false]);
  });

  it('malformed values refuse with the messages of the worker, naming the variable, never the value', () => {
    for (const [value, message] of [
      ['0', 'NOTIFIER_WEBHOOK_PORTS: ports are 1..65535'],
      ['65536', 'NOTIFIER_WEBHOOK_PORTS: ports are 1..65535'],
      ['443,https', 'NOTIFIER_WEBHOOK_PORTS: ports are 1..65535'],
      ['1.5', 'NOTIFIER_WEBHOOK_PORTS: ports are 1..65535'],
      ['-443', 'NOTIFIER_WEBHOOK_PORTS: ports are 1..65535'],
      ['ANY', 'NOTIFIER_WEBHOOK_PORTS: ports are 1..65535'],
      ['00000443', 'NOTIFIER_WEBHOOK_PORTS: ports are 1..65535'],
      ['9000-8000', 'NOTIFIER_WEBHOOK_PORTS: a range goes from the lower port to the higher one'],
      ['8000-70000', 'NOTIFIER_WEBHOOK_PORTS: ports are 1..65535'],
      ['443,,8443', 'NOTIFIER_WEBHOOK_PORTS: empty item'],
      ['443,', 'NOTIFIER_WEBHOOK_PORTS: empty item'],
    ] as const) {
      expect(failure(value)).toBe(message);
    }
  });

  it('bounds the list in length and items', () => {
    expect(failure('443,'.repeat(1100))).toBe('NOTIFIER_WEBHOOK_PORTS: longer than 4096 characters');
    expect(failure(Array.from({ length: 257 }, (_, n) => String(n + 1)).join(','))).toBe('NOTIFIER_WEBHOOK_PORTS: more than 256 items');
    expect(ports(Array.from({ length: 256 }, (_, n) => String(n + 1)).join(','))).toHaveLength(256);
  });
});

describe('webhookRefusal (T-450)', () => {
  it('names the allowed ports: none with any, the sentence of before T-450 with exactly 443, the list otherwise', () => {
    expect(webhookRefusal('any')).toBe('the address of the webhook is not allowed for a test (https to a public address only)');
    expect(webhookRefusal([443])).toBe('the address of the webhook is not allowed for a test (https on port 443 to a public address only)');
    expect(webhookRefusal([8443])).toBe('the address of the webhook is not allowed for a test (https on port 8443 to a public address only)');
    expect(webhookRefusal([443, [8000, 8100]])).toBe('the address of the webhook is not allowed for a test (https on ports 443, 8000-8100 to a public address only)');
    expect(webhookRefusal([[8000, 8100]])).toBe('the address of the webhook is not allowed for a test (https on ports 8000-8100 to a public address only)');
  });

  it('a list too long to name stays one bounded sentence (the error of the answer has at most 1000 characters)', () => {
    const many = ports(Array.from({ length: 256 }, (_, n) => `${n * 200 + 1}-${n * 200 + 100}`).join(','));
    const sentence = webhookRefusal(many);
    expect(sentence).toBe('the address of the webhook is not allowed for a test (https on the allowed ports to a public address only)');
    expect(sentence.length).toBeLessThan(1000);
  });
});
