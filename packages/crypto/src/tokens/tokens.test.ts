import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Secret } from '../redact/index.ts';
import { issueToken, maskToken, parseToken, TOKEN_PREFIXES, type TokenKind, verifyToken } from './index.ts';

const KINDS: readonly TokenKind[] = [
  'agent', 'ci', 'terraform', 'read', 'heartbeat', 'invite', 'passwordReset', 'ack', 'session', 'access', 'refresh',
  'pairing', 'subscription',
];
const all: [TokenKind, ...TokenKind[]] = ['agent', ...KINDS];

it('the list of kinds in the tests is complete', () => {
  expect([...KINDS].sort()).toEqual(Object.keys(TOKEN_PREFIXES).sort());
});

describe('issueToken', () => {
  it('prefixes of the mockups', () => {
    expect(TOKEN_PREFIXES).toMatchObject({ agent: 'dz_agent_', ci: 'dz_ci_', terraform: 'dz_tf_', read: 'dz_rd_' });
  });

  it('no prefix is the beginning of another one', () => {
    const prefixes = Object.values(TOKEN_PREFIXES);
    expect(prefixes.filter((a) => prefixes.some((b) => a !== b && b.startsWith(a)))).toEqual([]);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it.each(KINDS)('%s: form, hash and mask', (kind) => {
    const issued = issueToken(kind);
    const text = issued.token.expose();
    const prefix = TOKEN_PREFIXES[kind];
    expect(text.startsWith(prefix) && /^[0-9A-Za-z]{49}$/.test(text.slice(prefix.length))).toBe(true);
    expect(issued.hash.equals(createHash('sha256').update(text).digest())).toBe(true);
    expect(issued.mask === `${prefix}••••••••${text.slice(-4)}`).toBe(true);
    expect(inspect(issued, { showHidden: true, depth: 9 }).includes(text)).toBe(false);
    expect(JSON.stringify(issued).includes(text)).toBe(false);
  });

  it('every token is new and every position uses the whole alphabet', () => {
    const bodies = Array.from({ length: 3000 }, () => issueToken('ci').token.expose().slice(6, 49));
    expect(new Set(bodies).size).toBe(3000);
    expect(bodies.every((body) => body.length === 43)).toBe(true);
    // 62^43 is above 2^256: only the first position has a shorter alphabet.
    for (let i = 1; i < 43; i += 1) expect(new Set(bodies.map((body) => body[i])).size).toBe(62);
  });

  it('refuses an unknown kind', () => {
    for (const kind of ['other', '__proto__', 'constructor', undefined]) {
      expect((): unknown => Reflect.apply(issueToken, undefined, [kind])).toThrow(TypeError);
    }
  });
});

describe('parseToken', () => {
  it.each(KINDS)('%s: gives the kind and the hash, only for an allowed kind', (kind) => {
    const { token, hash } = issueToken(kind);
    const parsed = parseToken(token.expose(), ...all);
    expect(parsed?.kind).toBe(kind);
    expect(parsed?.hash.equals(hash)).toBe(true);
    expect(parseToken(token.expose(), kind)?.hash.equals(hash)).toBe(true);
    const [other = 'ci', ...others] = KINDS.filter((item) => item !== kind);
    expect(parseToken(token.expose(), other, ...others)).toBeNull();
  });

  it('rejects every changed character: the checksum finds typos', () => {
    const text = issueToken('ci').token.expose();
    for (let i = 0; i < text.length; i += 1) {
      for (const char of 'aZ09_') {
        if (text[i] === char) continue;
        expect(parseToken(text.slice(0, i) + char + text.slice(i + 1), ...all)).toBeNull();
      }
    }
  });

  it('rejects swapped neighbours', () => {
    const text = issueToken('ci').token.expose();
    for (let i = 6; i + 1 < text.length; i += 1) {
      if (text[i] === text[i + 1]) continue;
      const swapped = text.slice(0, i) + text.charAt(i + 1) + text.charAt(i) + text.slice(i + 2);
      expect(parseToken(swapped, ...all)).toBeNull();
    }
  });

  it('rejects a changed prefix, missing and extra characters', () => {
    const text = issueToken('ci').token.expose();
    const rest = text.slice('dz_ci_'.length);
    const variants = [
      `dz_tf_${rest}`, `dz_rd_${rest}`, `DZ_CI_${rest}`, rest, `x${text}`, `${text}x`, ` ${text}`, `${text}\n`, `${text}\0`,
      text.slice(0, -1), text.slice(1), `dz_ci_dz_ci_${rest}`, `dz__${rest}`, `dz_ci${rest}`, text.repeat(2),
    ];
    expect(variants.map((variant) => parseToken(variant, ...all))).toEqual(variants.map(() => null));
  });

  it.each([
    undefined, null, 1, true, {}, [], '', 'dz_', 'dz_ci_', 'dz_constructor_', `dz_ci_${'0'.repeat(49)}`, 'a'.repeat(1_000_000),
  ])('malformed input %#', (input) => {
    expect(parseToken(input, ...all)).toBeNull();
    expect(verifyToken(input, 'ci', Buffer.alloc(32))).toBe(false);
  });

  it('an array with a token, a String object and a Secret are not tokens', () => {
    const { token } = issueToken('ci');
    expect(parseToken([token.expose()], ...all)).toBeNull();
    expect(parseToken(Object(token.expose()), ...all)).toBeNull();
    expect(parseToken(token, ...all)).toBeNull();
  });

  it('no allowed kinds: nothing is accepted', () => {
    expect(Reflect.apply(parseToken, undefined, [issueToken('ci').token.expose()])).toBeNull();
  });
});

describe('verifyToken', () => {
  it('accepts only the token, the kind and the hash together', () => {
    for (const kind of ['heartbeat', 'ack', 'invite'] as const) {
      const a = issueToken(kind);
      const b = issueToken(kind);
      expect(verifyToken(a.token.expose(), kind, a.hash)).toBe(true);
      expect(verifyToken(a.token.expose(), kind, new Uint8Array(a.hash))).toBe(true);
      expect(verifyToken(a.token.expose(), kind, b.hash)).toBe(false);
      expect(verifyToken(a.token.expose(), 'ci', a.hash)).toBe(false);
    }
  });

  it('malformed hashes are false, never an exception', () => {
    const { token, hash } = issueToken('heartbeat');
    const broken = [
      undefined, null, '', hash.toString('hex'), [...hash], {}, Buffer.alloc(0), hash.subarray(1), Buffer.concat([hash, Buffer.of(0)]),
    ];
    expect(broken.map((value) => verifyToken(token.expose(), 'heartbeat', value))).toEqual(broken.map(() => false));
  });

  it('every bit of the hash counts', () => {
    const { token, hash } = issueToken('heartbeat');
    for (let i = 0; i < 256; i += 1) {
      const copy = Buffer.from(hash);
      copy.writeUInt8(copy.readUInt8(i >> 3) ^ (1 << (i & 7)), i >> 3);
      expect(verifyToken(token.expose(), 'heartbeat', copy)).toBe(false);
    }
  });
});

describe('maskToken', () => {
  it('shows the prefix and the last four characters, which belong to the checksum', () => {
    const issued = issueToken('ci');
    expect(maskToken(issued.token.expose()) === issued.mask).toBe(true);
    expect(issued.mask).toMatch(/^dz_ci_•{8}[0-9A-Za-z]{4}$/);
  });

  it.each(['', 'hunter2', 'dz_ci_short', undefined, null, 5, {}])('shows nothing of something else: %j', (value) => {
    expect(maskToken(value)).toBe('••••••••');
    expect(maskToken(new Secret(value))).toBe('••••••••');
  });
});
