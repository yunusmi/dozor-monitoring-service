import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Secret } from '../redact/index.ts';
import {
  generateWebhookSecret, MAX_CANONICAL_BYTES, MAX_WEBHOOK_SECRETS, parseWebhookSignature, MAX_WEBHOOK_SECRET_BYTES,
  MIN_WEBHOOK_SECRET_BYTES, signWebhook, verifyWebhook, webhookSecretProblem, WebhookSignError,
} from './index.ts';

// The string of the test of webhookCanonicalString in @dozor/core/notify.
const CANONICAL = 'dozor-webhook-v1\n1700000000\nout_42\n{"a":1}\nx';
const NOW = 1_700_000_000;
const a = generateWebhookSecret();
const b = generateWebhookSecret();
const c = generateWebhookSecret();

interface Overrides {
  readonly header?: unknown;
  readonly canonical?: unknown;
  readonly secrets?: unknown;
  readonly nowSec?: unknown;
  readonly toleranceSec?: unknown;
}

function verify(overrides: Overrides = {}): unknown {
  const input = { header: signWebhook(CANONICAL, [a]), canonical: CANONICAL, secrets: [a], nowSec: NOW, toleranceSec: 300, ...overrides };
  return Reflect.apply(verifyWebhook, undefined, [input]);
}

function signCode(canonical: unknown, secrets: unknown): string {
  try {
    Reflect.apply(signWebhook, undefined, [canonical, secrets]);
  } catch (error) {
    return error instanceof WebhookSignError ? error.code : 'another error';
  }
  return 'signed';
}

describe('signWebhook', () => {
  it('is a plain HMAC-SHA256 of the canonical string with the timestamp of that string', () => {
    const mac = createHmac('sha256', a.expose()).update(CANONICAL).digest('hex');
    expect(signWebhook(CANONICAL, [a])).toBe(`t=1700000000,v1=${mac}`);
  });

  it('known answer for receivers', () => {
    expect(signWebhook(CANONICAL, [new Secret('0123456789abcdef')])).toBe(
      't=1700000000,v1=60b9f2c9a98c75fc4eec3bf2677d7f2614e4d8ac0d88c5cc4d53b799a7ad7163',
    );
  });

  it('several secrets: one signature each, in order', () => {
    const header = signWebhook(CANONICAL, [a, b]);
    expect(header).toBe(`${signWebhook(CANONICAL, [a])},${signWebhook(CANONICAL, [b]).split(',')[1] ?? ''}`);
  });

  it.each<[string, unknown]>([
    ['not a string', 5],
    ['undefined', undefined],
    ['empty', ''],
    ['a bare body', '{"a":1}'],
    ['another version', CANONICAL.replace('v1', 'v2')],
    ['a timestamp with a leading zero', 'dozor-webhook-v1\n01\nid\n'],
    ['a negative timestamp', 'dozor-webhook-v1\n-1\nid\n'],
    ['a fractional timestamp', 'dozor-webhook-v1\n1.5\nid\n'],
    ['an unsafe timestamp', 'dozor-webhook-v1\n9999999999999999\nid\n'],
    ['no delivery id', 'dozor-webhook-v1\n1\n\n{}'],
    ['a delivery id of 129 characters', `dozor-webhook-v1\n1\n${'x'.repeat(129)}\n{}`],
    ['no body line', 'dozor-webhook-v1\n1\nid'],
    ['something before the version', ` ${CANONICAL}`],
    ['a lone surrogate', `${CANONICAL}\ud800`],
    ['too long', CANONICAL + 'x'.repeat(MAX_CANONICAL_BYTES)],
    ['too long only in UTF-8', CANONICAL + 'я'.repeat(MAX_CANONICAL_BYTES / 2)],
  ])('refuses the canonical string: %s', (_name, canonical) => {
    expect(signCode(canonical, [a])).toBe('bad_canonical');
    expect(verify({ canonical })).toBe(false);
  });

  it('an empty body, timestamp 0 and the longest string are fine', () => {
    const empty = 'dozor-webhook-v1\n0\nid\n';
    expect(verify({ canonical: empty, header: signWebhook(empty, [a]), nowSec: 0 })).toBe(true);
    const longest = CANONICAL + 'x'.repeat(MAX_CANONICAL_BYTES - CANONICAL.length);
    expect(verify({ canonical: longest, header: signWebhook(longest, [a]) })).toBe(true);
  });

  it.each<[string, unknown, string]>([
    ['none', [], 'no_secrets'],
    ['too many', Array.from({ length: MAX_WEBHOOK_SECRETS + 1 }, () => a), 'too_many_secrets'],
    ['an empty one', [new Secret('')], 'bad_secret'],
    ['15 bytes', [new Secret('x'.repeat(15))], 'bad_secret'],
    ['257 bytes', [new Secret('x'.repeat(257))], 'bad_secret'],
    ['257 bytes in UTF-8', [new Secret(`x${'я'.repeat(128)}`)], 'bad_secret'],
    ['a lone surrogate', [new Secret(`${'x'.repeat(20)}\ud800`)], 'bad_secret'],
    ['a bare string', ['x'.repeat(40)], 'bad_secret'],
    ['a Secret of undefined', [new Secret(undefined)], 'bad_secret'],
    ['one good and one bad', [a, new Secret('short')], 'bad_secret'],
  ])('refuses secrets: %s', (_name, secrets, code) => {
    expect(signCode(CANONICAL, secrets)).toBe(code);
    expect(verify({ secrets })).toBe(false);
  });

  it('16 and 256 bytes and the largest number of secrets are fine', () => {
    for (const length of [16, 256]) {
      const secret = new Secret('x'.repeat(length));
      expect(verify({ header: signWebhook(CANONICAL, [secret]), secrets: [secret] })).toBe(true);
    }
    expect(signCode(CANONICAL, Array.from({ length: MAX_WEBHOOK_SECRETS }, () => a))).toBe('signed');
  });

  it('errors quote nothing of the secret', () => {
    let shown = '';
    try {
      signWebhook(CANONICAL, [new Secret('marker')]);
    } catch (error) {
      shown = inspect(error, { showHidden: true, depth: 9 });
    }
    expect(shown.includes('bad_secret') && !shown.includes('marker')).toBe(true);
  });
});

describe('verifyWebhook', () => {
  it('accepts its own signature', () => {
    expect(verify()).toBe(true);
  });

  it('rotation: any common secret is enough, in any position', () => {
    for (const signing of [[a, b], [b, a], [a]]) {
      for (const checking of [[a], [a, c], [c, a]]) {
        expect(verify({ header: signWebhook(CANONICAL, signing), secrets: checking })).toBe(true);
      }
    }
    expect(verify({ header: signWebhook(CANONICAL, [a, b]), secrets: [c] })).toBe(false);
  });

  it('another body, delivery, secret or timestamp', () => {
    expect(verify({ canonical: CANONICAL.replace('"a":1', '"a":2') })).toBe(false);
    expect(verify({ canonical: CANONICAL.replace('out_42', 'out_43') })).toBe(false);
    expect(verify({ secrets: [b] })).toBe(false);
    expect(verify({ header: signWebhook(CANONICAL, [a]).replace('t=1700000000', 't=1700000001') })).toBe(false);
    // Both timestamps moved: the signature does not cover the new one.
    expect(
      verify({
        header: signWebhook(CANONICAL, [a]).replace('1700000000', '1700000100'),
        canonical: CANONICAL.replace('1700000000', '1700000100'),
      }),
    ).toBe(false);
  });

  it('every changed digit of the signature is refused', () => {
    const header = signWebhook(CANONICAL, [a]);
    const start = header.indexOf('v1=') + 3;
    for (let i = start; i < header.length; i += 1) {
      const other = header[i] === '0' ? '1' : '0';
      expect(verify({ header: header.slice(0, i) + other + header.slice(i + 1) })).toBe(false);
    }
  });

  it('replay window, inclusive on both sides', () => {
    for (const [nowSec, expected] of [[NOW + 300, true], [NOW + 301, false], [NOW - 300, true], [NOW - 301, false], [NOW + 300.5, false]] as const) {
      expect(verify({ nowSec })).toBe(expected);
    }
    // The same as checkReplayWindow of core: a window of zero is a configuration error.
    expect(verify({ toleranceSec: 0 })).toBe(false);
    expect(verify({ toleranceSec: 1 })).toBe(true);
  });

  it.each([Number.NaN, Infinity, -Infinity, undefined, null, '300', new Date()])('a wrong clock or tolerance fails closed: %s', (value) => {
    expect(verify({ nowSec: value })).toBe(false);
    expect(verify({ toleranceSec: value })).toBe(false);
  });

  it('a negative tolerance, no secrets and secrets of a wrong type fail closed', () => {
    expect(verify({ toleranceSec: -1 })).toBe(false);
    for (const secrets of [[], undefined, null, 'x', a, [undefined], Array.from({ length: 5 }, () => a)]) {
      expect(verify({ secrets })).toBe(false);
    }
  });

  const good = signWebhook(CANONICAL, [a]);
  const sig = good.split(',')[1] ?? '';
  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['null', null],
    ['a number', 1],
    ['an array (repeated header)', [good]],
    ['an object', { toString: () => good }],
    ['empty', ''],
    ['only commas', ',,,'],
    ['no timestamp', sig],
    ['no signature', 't=1700000000'],
    ['an empty signature', 't=1700000000,v1='],
    ['an unknown version only', good.replace('v1=', 'v0=')],
    ['two timestamps', `t=1700000000,${good}`],
    ['a timestamp with a sign', good.replace('t=', 't=+')],
    ['a timestamp with a space', good.replace('t=', 't= ')],
    ['a timestamp with a leading zero', good.replace('t=', 't=0')],
    ['a hexadecimal timestamp', good.replace('1700000000', '0x6553f100')],
    ['an exponent', good.replace('1700000000', '17e8')],
    ['an unsafe timestamp', good.replace('1700000000', '9999999999999999')],
    ['upper-case hex', `t=1700000000,v1=${sig.slice(3).toUpperCase().replace(/[0-9]$/, 'A')}`],
    ['63 digits', good.slice(0, -1)],
    ['65 digits', `${good}0`],
    ['a trailing line end', `${good}\n`],
    ['spaces', good.replace(',', ', ')],
    ['a broken second signature', `${good},v1=xyz`],
    ['a part without a name', `${good},=x`],
    ['a part without a value', `${good},x`],
    ['too many parts', good + ',x=1'.repeat(15)],
    ['too long', `${good},x=${'1'.repeat(1024)}`],
    ['enormous', 'v1='.repeat(1_000_000)],
    ['__proto__', '__proto__=1'],
  ])('malformed header: %s', (_name, header) => {
    expect(verify({ header })).toBe(false);
    expect(parseWebhookSignature(header)).toBeNull();
  });

  it('skips other versions and names next to v1', () => {
    expect(verify({ header: `${good},v2=anything,x=1` })).toBe(true);
  });
});

describe('sparse arrays and broken inputs', () => {
  it('a hole is an unusable secret, not one to skip', () => {
    const sparse: unknown[] = [];
    sparse[1] = a;
    expect(signCode(CANONICAL, sparse)).toBe('bad_secret');
    expect(signCode(CANONICAL, new Array(2))).toBe('bad_secret');
    expect(verify({ secrets: sparse })).toBe(false);
    expect(verify({ secrets: new Array(2) })).toBe(false);
    const tail: unknown[] = [a];
    tail.length = 2;
    expect(signCode(CANONICAL, tail)).toBe('bad_secret');
    expect(verify({ secrets: tail })).toBe(false);
  });

  it.each([undefined, null, 'x', 5, {}, { length: 1, 0: a }])('secrets that are not a list are refused: %#', (secrets) => {
    expect(signCode(CANONICAL, secrets)).toBe('no_secrets');
    expect(verify({ secrets })).toBe(false);
  });

  it('verifyWebhook never throws', () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    const revoked = Proxy.revocable([a], {});
    revoked.revoke();
    const inputs: unknown[] = [
      undefined, null, 1, '', [], {}, new Proxy({}, { get: boom }),
      { get header() { return boom(); } },
      { header: signWebhook(CANONICAL, [a]), canonical: CANONICAL, secrets: revoked.proxy, nowSec: NOW, toleranceSec: 300 },
      { header: signWebhook(CANONICAL, [a]), canonical: CANONICAL, secrets: new Proxy([a], { get: boom }), nowSec: NOW, toleranceSec: 300 },
      { header: signWebhook(CANONICAL, [a]), canonical: CANONICAL, secrets: [a], get nowSec() { return boom(); }, toleranceSec: 300 },
    ];
    for (const input of inputs) expect(Reflect.apply(verifyWebhook, undefined, [input])).toBe(false);
    for (const value of [Symbol('x'), 1n, () => 1, Object.create(null)]) {
      expect(verify({ header: value })).toBe(false);
      expect(verify({ canonical: value })).toBe(false);
      expect(verify({ secrets: [value] })).toBe(false);
      expect(verify({ nowSec: value })).toBe(false);
      expect(verify({ toleranceSec: value })).toBe(false);
    }
  });
});

describe('webhookSecretProblem', () => {
  it('agrees with signWebhook, exactly at the limits in bytes', () => {
    const texts = [
      'x'.repeat(MIN_WEBHOOK_SECRET_BYTES - 1), 'x'.repeat(MIN_WEBHOOK_SECRET_BYTES), 'я'.repeat(MIN_WEBHOOK_SECRET_BYTES / 2),
      'x'.repeat(MAX_WEBHOOK_SECRET_BYTES), 'x'.repeat(MAX_WEBHOOK_SECRET_BYTES + 1), 'я'.repeat(MAX_WEBHOOK_SECRET_BYTES / 2),
      `${'я'.repeat(MAX_WEBHOOK_SECRET_BYTES / 2)}x`, '', `${'x'.repeat(20)}\ud800`, generateWebhookSecret().expose(),
    ];
    const problems = texts.map((text) => webhookSecretProblem(text));
    expect(problems).toEqual(['too_short', null, null, null, 'too_long', null, 'too_long', 'too_short', 'not_text', null]);
    for (const [index, text] of texts.entries()) {
      expect(signCode(CANONICAL, [new Secret(text)])).toBe(problems[index] === null ? 'signed' : 'bad_secret');
    }
  });

  it('a wrong type, also a Secret, is a problem', () => {
    for (const value of [undefined, null, 1, {}, [], a, Buffer.alloc(32)]) expect(webhookSecretProblem(value)).toBe('not_text');
  });
});

describe('parseWebhookSignature', () => {
  it('gives the timestamp the receiver builds its canonical string from', () => {
    const parsed = parseWebhookSignature(signWebhook(CANONICAL, [a, b]));
    expect(parsed?.timestampSec).toBe(1_700_000_000);
    expect(parsed?.signatures.map((signature) => signature.length)).toEqual([32, 32]);
  });
});

it('generateWebhookSecret: 256 random bits, a Secret', () => {
  const secrets = Array.from({ length: 500 }, () => generateWebhookSecret().expose());
  expect(new Set(secrets).size).toBe(500);
  expect(secrets.every((text) => /^dz_whsec_[0-9A-Za-z]{43}$/.test(text))).toBe(true);
  expect(Secret.is(a) && !inspect(a).includes(a.expose())).toBe(true);
});
