import { describe, expect, it } from 'vitest';
import { CALLBACK_DATA_LENGTH, decodeCallback, signCallback, verifyCallback } from './callback.ts';

const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const OTHER = Buffer.from(Array.from({ length: 32 }, (_, i) => 64 - i));
const ORG = '01890000-0000-7000-8000-000000000001';
const INCIDENT = '01890000-0000-7000-8000-000000000002';
const USER = '01890000-0000-7000-8000-000000000003';
const STRANGER = '01890000-0000-7000-8000-000000000004';

/** The same vector is in apps/worker/src/notifier/telegram/callback.test.ts: worker and API must agree byte for byte. */
const VECTOR = {
  chat: 'AQGJAAAAAHAAgAAAAAAAAAEBiQAAAABwAIAAAAAAAAACqnDvON0wonTKgC48',
  personal: 'AgGJAAAAAHAAgAAAAAAAAAEBiQAAAABwAIAAAAAAAAACO_TdCLvKDaz2f43c',
};

describe('callback data of «Беру»', () => {
  it('is the shared test vector, 60 characters, within the 64 bytes Telegram allows', () => {
    const chat = signCallback([KEY], { kind: 'chat', orgId: ORG, incidentId: INCIDENT }, null);
    const personal = signCallback([KEY], { kind: 'personal', orgId: ORG, incidentId: INCIDENT }, USER);
    expect(chat).toBe(VECTOR.chat);
    expect(personal).toBe(VECTOR.personal);
    for (const data of [chat, personal]) {
      expect(data).toHaveLength(CALLBACK_DATA_LENGTH);
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      expect(data).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });

  it('decodes to its claim and verifies with the key, for the person it names only', () => {
    const chat = decodeCallback(VECTOR.chat);
    expect(chat).toMatchObject({ kind: 'chat', orgId: ORG, incidentId: INCIDENT });
    expect(chat !== null && verifyCallback([KEY], chat, null)).toBe(true);
    const personal = decodeCallback(VECTOR.personal);
    expect(personal).toMatchObject({ kind: 'personal', orgId: ORG, incidentId: INCIDENT });
    expect(personal !== null && verifyCallback([KEY], personal, USER)).toBe(true);
    expect(personal !== null && verifyCallback([KEY], personal, STRANGER)).toBe(false);
    // a personal button never passes as a chat button and the other way round
    expect(personal !== null && verifyCallback([KEY], personal, null)).toBe(false);
    expect(chat !== null && verifyCallback([KEY], chat, USER)).toBe(false);
  });

  it('a forged button fails: another key, another incident or company, a flipped kind, a cut MAC', () => {
    const forged = signCallback([OTHER], { kind: 'chat', orgId: ORG, incidentId: INCIDENT }, null);
    const decoded = decodeCallback(forged);
    expect(decoded !== null && verifyCallback([KEY], decoded, null)).toBe(false);
    const bytes = Buffer.from(VECTOR.chat, 'base64url');
    for (const at of [0, 1, 20, 40, 44]) {
      const altered = Buffer.from(bytes);
      altered[at] = (altered[at] ?? 0) ^ (at === 0 ? 0x03 : 0x01);
      const claim = decodeCallback(altered.toString('base64url'));
      expect(claim === null || !verifyCallback([KEY], claim, null), `byte ${at}`).toBe(true);
    }
    expect(decodeCallback(VECTOR.chat.slice(0, -2))).toBeNull();
    expect(decodeCallback(`${VECTOR.chat}AA`)).toBeNull();
  });

  it('rotation: the first key signs, every key of the list verifies', () => {
    const data = signCallback([OTHER, KEY], { kind: 'chat', orgId: ORG, incidentId: INCIDENT }, null);
    const decoded = decodeCallback(data);
    expect(decoded !== null && verifyCallback([KEY, OTHER], decoded, null)).toBe(true);
    expect(decoded !== null && verifyCallback([KEY], decoded, null)).toBe(false);
  });

  it('anything that is not a button of ours decodes to null and never throws', () => {
    for (const data of [undefined, null, 42, '', 'ack', 'x'.repeat(60), '!'.repeat(60), VECTOR.chat.replace(/^A/, 'B'), { data: VECTOR.chat }]) {
      expect(decodeCallback(data)).toBeNull();
    }
  });

  it('refuses to sign without a key, with a short key, or a personal button without its person', () => {
    expect(() => signCallback([], { kind: 'chat', orgId: ORG, incidentId: INCIDENT }, null)).toThrow(RangeError);
    expect(() => signCallback([Buffer.alloc(16, 1)], { kind: 'chat', orgId: ORG, incidentId: INCIDENT }, null)).toThrow(RangeError);
    expect(() => signCallback([KEY], { kind: 'personal', orgId: ORG, incidentId: INCIDENT }, null)).toThrow(TypeError);
    expect(() => signCallback([KEY], { kind: 'chat', orgId: 'nope', incidentId: INCIDENT }, null)).toThrow(TypeError);
  });
});
