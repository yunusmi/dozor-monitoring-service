import { describe, expect, it } from 'vitest';
import { Secret } from '../redact/index.ts';
import { generateTelegramSecretToken, verifyTelegramSecretToken } from './index.ts';

const expected = generateTelegramSecretToken();
const text = expected.expose();

it('generated in the alphabet of Telegram, always new', () => {
  const secrets = Array.from({ length: 500 }, () => generateTelegramSecretToken().expose());
  expect(new Set(secrets).size).toBe(500);
  expect(secrets.every((secret) => /^dz_tg_[0-9A-Za-z]{43}$/.test(secret))).toBe(true);
});

describe('verifyTelegramSecretToken', () => {
  it('accepts the same secret', () => {
    expect(verifyTelegramSecretToken(text, expected)).toBe(true);
    const longest = 'x'.repeat(256);
    expect(verifyTelegramSecretToken(longest, new Secret(longest))).toBe(true);
    const shortest = 'x'.repeat(32);
    expect(verifyTelegramSecretToken(shortest, new Secret(shortest))).toBe(true);
  });

  it('refuses every changed character and another length', () => {
    for (let i = 0; i < text.length; i += 1) {
      const other = text[i] === 'a' ? 'b' : 'a';
      expect(verifyTelegramSecretToken(text.slice(0, i) + other + text.slice(i + 1), expected)).toBe(false);
    }
    for (const wrong of [text.slice(1), text.slice(0, -1), `${text}x`, `${text}\0`, ` ${text}`, text.toUpperCase(), 'x'.repeat(1_000_000)]) {
      expect(verifyTelegramSecretToken(wrong, expected)).toBe(false);
    }
  });

  it.each([undefined, null, '', 1, true, {}, []])('a missing or malformed header %#', (received) => {
    expect(verifyTelegramSecretToken(received, expected)).toBe(false);
  });

  it('a repeated header and a Secret as the received value are refused', () => {
    expect(verifyTelegramSecretToken([text], expected)).toBe(false);
    expect(verifyTelegramSecretToken(expected, expected)).toBe(false);
  });

  // A secret that was never configured must not be matched by a request without a header.
  it.each([
    new Secret(''), new Secret(undefined), new Secret(null), undefined, null, '', text, new Secret('x'.repeat(31)), new Secret('x'.repeat(257)),
    new Secret(`${'x'.repeat(40)}\n`), new Secret('я'.repeat(40)), { expose: () => text },
  ])('an unusable expected secret %# matches nothing', (wrong) => {
    for (const received of ['', undefined, null, text, 'x'.repeat(31), 'x'.repeat(257), `${'x'.repeat(40)}\n`, 'я'.repeat(40), wrong]) {
      expect(Reflect.apply(verifyTelegramSecretToken, undefined, [received, wrong])).toBe(false);
    }
  });
});
