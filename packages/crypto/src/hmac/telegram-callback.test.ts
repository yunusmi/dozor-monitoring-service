// The «Беру» callback codec (T-301): one codec for the worker (sign) and the API (verify), keyring rotation, the T-053 format kept
// verifiable with the legacy keys during the rolling deploy.
import { createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseKeyring } from '../keyring/index.ts';
import {
  type DecodedTelegramCallback,
  decodeTelegramCallback,
  signTelegramCallback,
  TELEGRAM_CALLBACK_DATA_LENGTH,
  verifyTelegramCallback,
} from './index.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const INCIDENT = '01890000-0000-7000-8000-000000000002';
const USER = '01890000-0000-7000-8000-000000000003';
const STRANGER = '01890000-0000-7000-8000-000000000004';
const key1 = randomBytes(32).toString('base64');
const key2 = randomBytes(32).toString('base64');
const onlyK1 = parseKeyring(`k1:active:${key1}`);
const chatClaim = { kind: 'chat', orgId: ORG, incidentId: INCIDENT } as const;
const personalClaim = { kind: 'personal', orgId: ORG, incidentId: INCIDENT } as const;

/** The test vector of the T-053 codec (apps/worker and apps/api callback.test.ts before T-301): live buttons carry this format. */
const LEGACY_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const LEGACY_OTHER = Buffer.from(Array.from({ length: 32 }, (_, i) => 64 - i));
const LEGACY = {
  chat: 'AQGJAAAAAHAAgAAAAAAAAAEBiQAAAABwAIAAAAAAAAACqnDvON0wonTKgC48',
  personal: 'AgGJAAAAAHAAgAAAAAAAAAEBiQAAAABwAIAAAAAAAAACO_TdCLvKDaz2f43c',
};

function decoded(data: string): DecodedTelegramCallback {
  const out = decodeTelegramCallback(data);
  if (out === null) throw new Error('not a button');
  return out;
}

describe('signTelegramCallback', () => {
  // Part of the buttons in sent messages: a change makes every live button «Кнопка недействительна».
  it('known answer: kind 0x11/0x12, the ids, 12 bytes of HMAC-SHA256 under HKDF(master, "dozor/crypto/v1", "dozor/v1/mac/telegram-callback")', () => {
    const master = createHash('sha256').update('dozor test fixture').digest();
    const fixed = parseKeyring(`k1:active:${master.toString('base64')}`);
    const subkey = Buffer.from(hkdfSync('sha256', master, Buffer.from('dozor/crypto/v1'), Buffer.from('dozor/v1/mac/telegram-callback'), 32));
    const field = (bytes: Buffer): Buffer => Buffer.concat([u32(bytes.length), bytes]);
    const id = (uuid: string): Buffer => Buffer.from(uuid.replaceAll('-', ''), 'hex');
    for (const [claim, userId, kind] of [
      [chatClaim, null, 0x11],
      [personalClaim, USER, 0x12],
    ] as const) {
      const fields = [Buffer.from('dozor/telegram-callback/v2'), Buffer.from([kind]), id(ORG), id(INCIDENT), userId === null ? Buffer.alloc(0) : id(userId)];
      const mac = createHmac('sha256', subkey).update(Buffer.concat(fields.map(field))).digest().subarray(0, 12);
      const expected = Buffer.concat([Buffer.from([kind]), id(ORG), id(INCIDENT), mac]).toString('base64url');
      expect(signTelegramCallback(fixed, claim, userId)).toBe(expected);
    }
  });

  it('60 characters of base64url, within the 64 bytes Telegram allows', () => {
    for (const data of [signTelegramCallback(onlyK1, chatClaim, null), signTelegramCallback(onlyK1, personalClaim, USER)]) {
      expect(data).toHaveLength(TELEGRAM_CALLBACK_DATA_LENGTH);
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      expect(data).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });

  it('refuses a personal button without its person, a chat button with one, an id that is not a UUID, another kind', () => {
    expect(() => signTelegramCallback(onlyK1, personalClaim, null)).toThrow(TypeError);
    expect(() => signTelegramCallback(onlyK1, chatClaim, USER)).toThrow(TypeError);
    expect(() => signTelegramCallback(onlyK1, { ...chatClaim, orgId: 'nope' }, null)).toThrow(TypeError);
    expect(() => signTelegramCallback(onlyK1, { ...chatClaim, incidentId: '00000000-0000-0000-0000-000000000000' }, null)).toThrow(TypeError);
    expect(() => signTelegramCallback(onlyK1, personalClaim, 'nope')).toThrow(TypeError);
    expect((): unknown => Reflect.apply(signTelegramCallback, undefined, [onlyK1, { ...chatClaim, kind: 'other' }, null])).toThrow(TypeError);
  });
});

describe('decodeTelegramCallback / verifyTelegramCallback', () => {
  it('decodes to its claim and verifies under the keyring, for the person it names only', () => {
    const chat = decoded(signTelegramCallback(onlyK1, chatClaim, null));
    expect(chat).toMatchObject({ format: 'keyring', kind: 'chat', orgId: ORG, incidentId: INCIDENT });
    expect(verifyTelegramCallback(onlyK1, chat, null)).toBe(true);
    const personal = decoded(signTelegramCallback(onlyK1, personalClaim, USER));
    expect(personal).toMatchObject({ format: 'keyring', kind: 'personal', orgId: ORG, incidentId: INCIDENT });
    expect(verifyTelegramCallback(onlyK1, personal, USER)).toBe(true);
    expect(verifyTelegramCallback(onlyK1, personal, USER.toUpperCase())).toBe(true);
    expect(verifyTelegramCallback(onlyK1, personal, STRANGER)).toBe(false);
    // a personal button never passes as a chat button and the other way round
    expect(verifyTelegramCallback(onlyK1, personal, null)).toBe(false);
    expect(verifyTelegramCallback(onlyK1, chat, USER)).toBe(false);
  });

  it('a forged button fails: another keyring, every altered byte, a flipped kind, a cut or longer MAC', () => {
    const other = parseKeyring(`k1:active:${key2}`);
    expect(verifyTelegramCallback(onlyK1, decoded(signTelegramCallback(other, chatClaim, null)), null)).toBe(false);
    const data = signTelegramCallback(onlyK1, chatClaim, null);
    const bytes = Buffer.from(data, 'base64url');
    for (let at = 0; at < bytes.length; at += 1) {
      for (const flip of [0x01, 0x03, 0x80]) {
        const altered = Buffer.from(bytes);
        altered[at] = (altered[at] ?? 0) ^ flip;
        const claim = decodeTelegramCallback(altered.toString('base64url'));
        expect(claim === null || (!verifyTelegramCallback(onlyK1, claim, null) && !verifyTelegramCallback(onlyK1, claim, USER)), `byte ${at} ^ ${flip}`).toBe(true);
      }
    }
    const good = decoded(data);
    expect(verifyTelegramCallback(onlyK1, { ...good, mac: good.mac.subarray(0, 11) }, null)).toBe(false);
    expect(verifyTelegramCallback(onlyK1, { ...good, mac: Buffer.concat([good.mac, Buffer.alloc(1)]) }, null)).toBe(false);
    expect(verifyTelegramCallback(onlyK1, { ...good, incidentId: STRANGER }, null)).toBe(false);
    expect(verifyTelegramCallback(onlyK1, { ...good, orgId: STRANGER }, null)).toBe(false);
  });

  it('rotation of ENCRYPTION_KEY: a button signed before the switch verifies at every step until its key is removed', () => {
    const before = decoded(signTelegramCallback(onlyK1, chatClaim, null));
    const added = parseKeyring(`k1:active:${key1},k2:decrypt:${key2}`);
    const switched = parseKeyring(`k1:decrypt:${key1},k2:active:${key2}`);
    const removed = parseKeyring(`k2:active:${key2}`);
    expect(verifyTelegramCallback(added, before, null)).toBe(true);
    expect(verifyTelegramCallback(switched, before, null)).toBe(true);
    expect(verifyTelegramCallback(removed, before, null)).toBe(false);
    const after = decoded(signTelegramCallback(switched, personalClaim, USER));
    expect(after.mac.equals(decoded(signTelegramCallback(onlyK1, personalClaim, USER)).mac)).toBe(false);
    expect(verifyTelegramCallback(removed, after, USER)).toBe(true);
    // an API still on step 1 verifies what a switched worker signed
    expect(verifyTelegramCallback(added, after, USER)).toBe(true);
    expect(verifyTelegramCallback(onlyK1, after, USER)).toBe(false);
  });

  it('anything that is not a button of ours decodes to null and never throws', () => {
    const data = signTelegramCallback(onlyK1, chatClaim, null);
    const kindless = Buffer.from(data, 'base64url');
    for (const kind of [0x00, 0x03, 0x10, 0x13, 0x21, 0xff]) {
      kindless[0] = kind;
      expect(decodeTelegramCallback(kindless.toString('base64url')), `kind ${kind}`).toBeNull();
    }
    for (const bad of [undefined, null, 42, '', 'ack', 'x'.repeat(59), '!'.repeat(60), `${data}AA`, data.slice(0, -2), `${data.slice(0, -1)}=`, { data }, [data]]) {
      expect(decodeTelegramCallback(bad)).toBeNull();
    }
    // the last character carries 2 unused bits: a non-canonical spelling of the same bytes is refused
    const last = data.at(-1) ?? 'A';
    const sibling = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.split('').find((c) => c !== last && Buffer.from(`${data.slice(0, -1)}${c}`, 'base64url').equals(Buffer.from(data, 'base64url')));
    if (sibling !== undefined) expect(decodeTelegramCallback(`${data.slice(0, -1)}${sibling}`)).toBeNull();
  });

  it('a decoded value that was not made by decode (a wrong format, kind or MAC type) verifies nothing, never throws', () => {
    const good = decoded(signTelegramCallback(onlyK1, chatClaim, null));
    for (const bad of [
      { ...good, format: 'other' },
      { ...good, kind: 'other' },
      { ...good, mac: [...good.mac] },
      { ...good, mac: good.mac.toString('hex') },
      { ...good, orgId: 'nope' },
      { ...good, incidentId: undefined },
    ]) {
      expect(Reflect.apply(verifyTelegramCallback, undefined, [onlyK1, bad, null])).toBe(false);
    }
  });
});

describe('LEGACY: buttons of a T-053 worker during the rolling deploy', () => {
  it('the T-053 test vector decodes as legacy and verifies with its key of TELEGRAM_CALLBACK_KEYS', () => {
    const chat = decoded(LEGACY.chat);
    expect(chat).toMatchObject({ format: 'legacy', kind: 'chat', orgId: ORG, incidentId: INCIDENT });
    expect(verifyTelegramCallback(onlyK1, chat, null, [LEGACY_KEY])).toBe(true);
    // the old list rotated too: any key of it verifies
    expect(verifyTelegramCallback(onlyK1, chat, null, [LEGACY_OTHER, LEGACY_KEY])).toBe(true);
    const personal = decoded(LEGACY.personal);
    expect(personal).toMatchObject({ format: 'legacy', kind: 'personal' });
    expect(verifyTelegramCallback(onlyK1, personal, USER, [LEGACY_KEY])).toBe(true);
    expect(verifyTelegramCallback(onlyK1, personal, STRANGER, [LEGACY_KEY])).toBe(false);
  });

  it('without the legacy keys (the variable removed from the API) an old button verifies nothing', () => {
    expect(verifyTelegramCallback(onlyK1, decoded(LEGACY.chat), null)).toBe(false);
    expect(verifyTelegramCallback(onlyK1, decoded(LEGACY.chat), null, [])).toBe(false);
    expect(verifyTelegramCallback(onlyK1, decoded(LEGACY.chat), null, [LEGACY_OTHER])).toBe(false);
    // a legacy key of another length is skipped, not padded
    expect(verifyTelegramCallback(onlyK1, decoded(LEGACY.chat), null, [LEGACY_KEY.subarray(0, 16), Buffer.concat([LEGACY_KEY, Buffer.alloc(1)])])).toBe(false);
  });

  it('no button passes under the keys of the other format', () => {
    // the T-053 MAC with the legacy key placed after a keyring kind byte: refused (the keyring checks the new format)
    const relabelled = Buffer.from(LEGACY.chat, 'base64url');
    relabelled[0] = 0x11;
    expect(verifyTelegramCallback(onlyK1, decoded(relabelled.toString('base64url')), null, [LEGACY_KEY])).toBe(false);
    // a keyring button relabelled as legacy, verified with the raw subkey bytes or anything else as a legacy key: refused
    const fresh = Buffer.from(signTelegramCallback(onlyK1, chatClaim, null), 'base64url');
    fresh[0] = 0x01;
    expect(verifyTelegramCallback(onlyK1, decoded(fresh.toString('base64url')), null, [LEGACY_KEY, Buffer.from(key1, 'base64')])).toBe(false);
  });

  it('a forged legacy button fails: another key, an altered byte', () => {
    const bytes = Buffer.from(LEGACY.chat, 'base64url');
    for (const at of [1, 20, 40, 44]) {
      const altered = Buffer.from(bytes);
      altered[at] = (altered[at] ?? 0) ^ 0x01;
      expect(verifyTelegramCallback(onlyK1, decoded(altered.toString('base64url')), null, [LEGACY_KEY]), `byte ${at}`).toBe(false);
    }
  });
});

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}
