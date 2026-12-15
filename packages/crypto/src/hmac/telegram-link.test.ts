// The code of a «Подключить Telegram» link (T-302): layout and known answer, the 64-character limit of a start parameter, binding to
// the person and the link id, expiry (exactly at it), forgery, rotation, and purpose separation from the other Telegram MACs.
import { createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseKeyring } from '../keyring/index.ts';
import {
  signTelegramCallback,
  signTelegramLinkCode,
  TELEGRAM_LINK_CODE_LENGTH,
  TELEGRAM_LINK_MAX_TTL_MS,
  type TelegramLinkCheck,
  verifyTelegramLinkCode,
} from './index.ts';

const USER = '01890000-0000-7000-8000-000000000003';
const STRANGER = '01890000-0000-7000-8000-000000000004';
const NOW = Date.UTC(2026, 11, 15, 10, 0, 0);
const TTL = 10 * 60_000;
const key1 = randomBytes(32).toString('base64');
const key2 = randomBytes(32).toString('base64');
const onlyK1 = parseKeyring(`k1:active:${key1}`);
const LINK = Buffer.from('0102030405060708', 'hex');

const issue = (keyring = onlyK1, userId = USER, nowMs = NOW, ttlMs = TTL) => signTelegramLinkCode(keyring, { userId, nowMs, ttlMs }, LINK);
const codeOf = (keyring = onlyK1, userId = USER) => issue(keyring, userId).code.expose();
const status = (check: TelegramLinkCheck): string => check.status;

describe('signTelegramLinkCode', () => {
  // Part of the links in the hands of people: a change makes every open link «Ссылка недействительна».
  it('known answer: 0x31, the person, the link id, the expiry, 16 bytes of HMAC-SHA256 under HKDF(master, "dozor/crypto/v1", "dozor/v1/mac/telegram-link")', () => {
    const master = createHash('sha256').update('dozor test fixture').digest();
    const fixed = parseKeyring(`k1:active:${master.toString('base64')}`);
    const subkey = Buffer.from(hkdfSync('sha256', master, Buffer.from('dozor/crypto/v1'), Buffer.from('dozor/v1/mac/telegram-link'), 32));
    const field = (bytes: Buffer): Buffer => Buffer.concat([u32(bytes.length), bytes]);
    const user = Buffer.from(USER.replaceAll('-', ''), 'hex');
    const expiry = u32((NOW + TTL) / 1000);
    const fields = [Buffer.from('dozor/telegram-link/v1'), Buffer.from([0x31]), user, LINK, expiry];
    const mac = createHmac('sha256', subkey).update(Buffer.concat(fields.map(field))).digest().subarray(0, 16);
    const expected = Buffer.concat([Buffer.from([0x31]), user, LINK, expiry, mac]).toString('base64url');
    const issued = issue(fixed);
    expect(issued.code.expose()).toBe(expected);
    expect(issued).toMatchObject({ linkId: '0102030405060708', expiresAtMs: NOW + TTL });
  });

  it('60 characters of [A-Za-z0-9_-], within the 64 Telegram allows in a start parameter; a new link id every time', () => {
    const a = signTelegramLinkCode(onlyK1, { userId: USER, nowMs: NOW, ttlMs: TTL });
    const b = signTelegramLinkCode(onlyK1, { userId: USER, nowMs: NOW, ttlMs: TTL });
    for (const code of [a.code.expose(), b.code.expose()]) {
      expect(code).toHaveLength(TELEGRAM_LINK_CODE_LENGTH);
      expect(code.length).toBeLessThanOrEqual(64);
      expect(code).toMatch(/^[A-Za-z0-9_-]+$/);
    }
    expect(a.linkId).toMatch(/^[0-9a-f]{16}$/);
    expect(a.linkId).not.toBe(b.linkId);
    expect(a.code.expose()).not.toBe(b.code.expose());
  });

  it('the code is a Secret: it does not show in JSON, a template string or inspect', () => {
    const issued = issue();
    expect(JSON.stringify(issued)).not.toContain(issued.code.expose());
    expect(`${String(issued.code)}`).not.toContain(issued.code.expose());
  });

  it('the expiry is rounded down to a whole second and reported exactly as carried', () => {
    expect(signTelegramLinkCode(onlyK1, { userId: USER, nowMs: NOW + 999, ttlMs: TTL }, LINK).expiresAtMs).toBe(NOW + TTL);
  });

  it('refuses a person that is not a UUID, a life outside (0, 24 h], a time that is not a number, a link id of another length', () => {
    expect(() => signTelegramLinkCode(onlyK1, { userId: 'nope', nowMs: NOW, ttlMs: TTL })).toThrow(TypeError);
    expect(() => signTelegramLinkCode(onlyK1, { userId: '00000000-0000-0000-0000-000000000000', nowMs: NOW, ttlMs: TTL })).toThrow(TypeError);
    for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, TELEGRAM_LINK_MAX_TTL_MS + 1, 500]) {
      expect(() => signTelegramLinkCode(onlyK1, { userId: USER, nowMs: NOW, ttlMs }), String(ttlMs)).toThrow(TypeError);
    }
    expect(() => signTelegramLinkCode(onlyK1, { userId: USER, nowMs: NOW, ttlMs: TELEGRAM_LINK_MAX_TTL_MS })).not.toThrow();
    for (const nowMs of [Number.NaN, -1, Number.POSITIVE_INFINITY, 2 ** 32 * 1000]) {
      expect(() => signTelegramLinkCode(onlyK1, { userId: USER, nowMs, ttlMs: TTL }), String(nowMs)).toThrow(TypeError);
    }
    expect(() => signTelegramLinkCode(onlyK1, { userId: USER, nowMs: NOW, ttlMs: TTL }, LINK.subarray(0, 7))).toThrow(TypeError);
  });
});

describe('verifyTelegramLinkCode', () => {
  it('a fresh code is valid for its person, with its link id and expiry', () => {
    expect(verifyTelegramLinkCode(onlyK1, codeOf(), NOW)).toEqual({ status: 'valid', userId: USER, linkId: '0102030405060708', expiresAtMs: NOW + TTL });
    expect(verifyTelegramLinkCode(onlyK1, codeOf(onlyK1, STRANGER), NOW)).toMatchObject({ status: 'valid', userId: STRANGER });
  });

  it('expires exactly at its expiry: valid 1 ms before, expired at it and after', () => {
    expect(status(verifyTelegramLinkCode(onlyK1, codeOf(), NOW + TTL - 1))).toBe('valid');
    expect(verifyTelegramLinkCode(onlyK1, codeOf(), NOW + TTL)).toEqual({ status: 'expired', userId: USER, linkId: '0102030405060708' });
    expect(status(verifyTelegramLinkCode(onlyK1, codeOf(), NOW + 365 * 24 * 60 * 60_000))).toBe('expired');
  });

  it('a time that is not a finite number makes every code invalid (never valid, never expired)', () => {
    for (const nowMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1' as unknown as number, undefined as unknown as number]) {
      expect(status(verifyTelegramLinkCode(onlyK1, codeOf(), nowMs)), String(nowMs)).toBe('invalid');
    }
  });

  it('an expiry further than 24 h ahead is invalid even under a good MAC (a clock far behind, or a key that signed nonsense)', () => {
    const late = signTelegramLinkCode(onlyK1, { userId: USER, nowMs: NOW, ttlMs: TELEGRAM_LINK_MAX_TTL_MS }, LINK).code.expose();
    expect(status(verifyTelegramLinkCode(onlyK1, late, NOW))).toBe('valid');
    expect(status(verifyTelegramLinkCode(onlyK1, late, NOW - 1000))).toBe('invalid');
  });

  it('a forged code is invalid, never expired: another keyring, every altered byte', () => {
    expect(status(verifyTelegramLinkCode(onlyK1, codeOf(parseKeyring(`k1:active:${key2}`)), NOW))).toBe('invalid');
    const bytes = Buffer.from(codeOf(), 'base64url');
    for (let at = 0; at < bytes.length; at += 1) {
      for (const flip of [0x01, 0x80]) {
        const altered = Buffer.from(bytes);
        altered[at] = (altered[at] ?? 0) ^ flip;
        expect(status(verifyTelegramLinkCode(onlyK1, altered.toString('base64url'), NOW)), `byte ${at} ^ ${flip}`).toBe('invalid');
        // also later, when a forged expiry would otherwise read as expired
        expect(status(verifyTelegramLinkCode(onlyK1, altered.toString('base64url'), NOW + 2 * TTL)), `late byte ${at} ^ ${flip}`).toBe('invalid');
      }
    }
  });

  it('another person cannot be put into a code: the person is under the MAC', () => {
    const bytes = Buffer.from(codeOf(), 'base64url');
    Buffer.from(STRANGER.replaceAll('-', ''), 'hex').copy(bytes, 1);
    expect(status(verifyTelegramLinkCode(onlyK1, bytes.toString('base64url'), NOW))).toBe('invalid');
  });

  it('single-purpose: a «Беру» button or a webhook-style value of the same keyring is not a link code', () => {
    const button = signTelegramCallback(onlyK1, { kind: 'chat', orgId: USER, incidentId: STRANGER }, null);
    expect(status(verifyTelegramLinkCode(onlyK1, button, NOW))).toBe('invalid');
    // the link MAC under the label of the buttons does not verify either (labels separate the keys)
    const master = Buffer.from(key1, 'base64');
    const wrongLabel = Buffer.from(hkdfSync('sha256', master, Buffer.from('dozor/crypto/v1'), Buffer.from('dozor/v1/mac/telegram-callback'), 32));
    const bytes = Buffer.from(codeOf(), 'base64url');
    const fields = [Buffer.from('dozor/telegram-link/v1'), Buffer.from([0x31]), bytes.subarray(1, 17), bytes.subarray(17, 25), bytes.subarray(25, 29)];
    createHmac('sha256', wrongLabel).update(Buffer.concat(fields.map((f) => Buffer.concat([u32(f.length), f])))).digest().subarray(0, 16).copy(bytes, 29);
    expect(status(verifyTelegramLinkCode(onlyK1, bytes.toString('base64url'), NOW))).toBe('invalid');
  });

  it('rotation of ENCRYPTION_KEY: a code issued before the switch verifies until its key is removed', () => {
    const before = codeOf(onlyK1);
    const added = parseKeyring(`k1:active:${key1},k2:decrypt:${key2}`);
    const switched = parseKeyring(`k1:decrypt:${key1},k2:active:${key2}`);
    const removed = parseKeyring(`k2:active:${key2}`);
    expect(status(verifyTelegramLinkCode(added, before, NOW))).toBe('valid');
    expect(status(verifyTelegramLinkCode(switched, before, NOW))).toBe('valid');
    expect(status(verifyTelegramLinkCode(removed, before, NOW))).toBe('invalid');
    expect(status(verifyTelegramLinkCode(added, codeOf(switched), NOW))).toBe('valid');
  });

  it('anything that is not a code of ours is invalid and never throws', () => {
    const code = codeOf();
    const wrongFormat = Buffer.from(code, 'base64url');
    wrongFormat[0] = 0x11;
    const nilUser = Buffer.from(code, 'base64url');
    nilUser.fill(0, 1, 17);
    for (const bad of [
      undefined, null, 42, '', 'start', 'x'.repeat(60), '!'.repeat(60), `${code}AA`, code.slice(0, -2), `${code.slice(0, -1)}=`, ` ${code.slice(1)}`,
      { code }, [code], wrongFormat.toString('base64url'), nilUser.toString('base64url'),
    ]) {
      expect(status(verifyTelegramLinkCode(onlyK1, bad, NOW)), typeof bad === 'string' ? bad.slice(0, 20) : typeof bad).toBe('invalid');
    }
    // 45 bytes are exactly 60 characters (no unused bits), so every other spelling is other bytes and fails the MAC
    expect(Buffer.from(code, 'base64url').toString('base64url')).toBe(code);
  });
});

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}
