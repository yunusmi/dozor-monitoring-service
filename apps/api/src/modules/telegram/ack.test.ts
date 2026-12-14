// precheck of a «Беру» press (no database): the form of the button, the MAC of a chat button under the keyring or, LEGACY, under the
// T-053 keys while the API still has TELEGRAM_CALLBACK_KEYS, and the private chat of a personal button.
import { createHmac, randomBytes } from 'node:crypto';
import { signTelegramCallback } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { describe, expect, it } from 'vitest';
import { type Press, precheck } from './ack.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const INCIDENT = '01890000-0000-7000-8000-000000000002';
const USER = '01890000-0000-7000-8000-000000000003';
const KEYRING = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const LEGACY_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
/** The T-053 test vector (chat button of ORG/INCIDENT under LEGACY_KEY): a button already in a sent message. */
const LEGACY_CHAT = 'AQGJAAAAAHAAgAAAAAAAAAEBiQAAAABwAIAAAAAAAAACqnDvON0wonTKgC48';

const press = (data: string, over: Partial<Press> = {}): Press => ({ bot: 'shared', data, fromId: 7001, fromBot: false, chatId: -100500, chatType: 'supergroup', ...over });

describe('precheck', () => {
  const withLegacy = { keyring: KEYRING, legacyKeys: [LEGACY_KEY] };
  const withoutLegacy = { keyring: KEYRING, legacyKeys: [] };

  it('a chat button signed under the keyring passes, with or without the legacy keys', () => {
    const data = signTelegramCallback(KEYRING, { kind: 'chat', orgId: ORG, incidentId: INCIDENT }, null);
    expect(precheck(press(data), withLegacy)).toMatchObject({ format: 'keyring', orgId: ORG, incidentId: INCIDENT });
    expect(precheck(press(data), withoutLegacy)).not.toBeNull();
    expect(precheck(press(data), { ...withoutLegacy, keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`) })).toBeNull();
  });

  it('LEGACY: a T-053 chat button passes only while the legacy keys are set; then it is refused', () => {
    expect(precheck(press(LEGACY_CHAT), withLegacy)).toMatchObject({ format: 'legacy', orgId: ORG, incidentId: INCIDENT });
    expect(precheck(press(LEGACY_CHAT), withoutLegacy)).toBeNull();
    // the legacy key is never a keyring key: signing the T-053 way with a key the API does not list fails
    const forged = Buffer.from(LEGACY_CHAT, 'base64url');
    const fields = [Buffer.from('dozor/telegram-callback/v1'), forged.subarray(0, 1), forged.subarray(1, 17), forged.subarray(17, 33), Buffer.alloc(0)];
    const input = Buffer.concat(fields.flatMap((field) => [Buffer.from([0, 0, 0, field.length]), field]));
    createHmac('sha256', randomBytes(32)).update(input).digest().copy(forged, 33, 0, 12);
    expect(precheck(press(forged.toString('base64url')), withLegacy)).toBeNull();
  });

  it('a personal button is only taken in the private chat of the presser (its MAC is checked against the person later)', () => {
    const data = signTelegramCallback(KEYRING, { kind: 'personal', orgId: ORG, incidentId: INCIDENT }, USER);
    expect(precheck(press(data), withLegacy)).toBeNull();
    expect(precheck(press(data, { chatId: 7001, chatType: 'private' }), withLegacy)).toMatchObject({ kind: 'personal' });
    expect(precheck(press(data, { chatId: 7002, chatType: 'private' }), withLegacy)).toBeNull();
  });

  it('a bot, a malformed presser or data that is not a button: refused', () => {
    const data = signTelegramCallback(KEYRING, { kind: 'chat', orgId: ORG, incidentId: INCIDENT }, null);
    for (const over of [{ fromBot: true }, { fromId: 0 }, { fromId: -1 }, { fromId: Number.NaN }, { fromId: 2 ** 60 }, { data: undefined }, { data: 'x'.repeat(60) }]) {
      expect(precheck(press(data, over), withLegacy), JSON.stringify(over)).toBeNull();
    }
  });
});
