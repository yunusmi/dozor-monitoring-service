// The /start of a Telegram link before the database (T-302): which messages are read at all, and that a forged or expired code never
// opens a scope. The ledger, the upsert and the audit are tested against the database in link.integration.ts.
import { randomBytes } from 'node:crypto';
import { signTelegramLinkCode, TELEGRAM_LINK_MAX_TTL_MS } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { describe, expect, it } from 'vitest';
import { type LinkMessage, linkTelegram, linkText, startPayload, TELEGRAM_LINK_TTL_MS } from './link.ts';

const KEYRING = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const FORGER = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const USER = '01890000-0000-7000-8000-000000000003';
const NOW = new Date(Date.UTC(2026, 11, 15, 10, 0, 0));
const TG = 7001;

/** Scopes that record whether the account scope was opened, and never open one. */
function noScopes(): { scopes: { user: () => Promise<never> }; opened: string[] } {
  const opened: string[] = [];
  return { opened, scopes: { user: () => (opened.push('user'), Promise.reject(new Error('no database in this test'))) } };
}

const code = (keyring = KEYRING, nowMs = NOW.getTime()) => signTelegramLinkCode(keyring, { userId: USER, nowMs, ttlMs: TELEGRAM_LINK_TTL_MS }).code.expose();
const message = (over: Partial<LinkMessage> = {}): LinkMessage => ({ bot: 'shared', text: `/start ${code()}`, fromId: TG, fromBot: false, chatId: TG, chatType: 'private', ...over });

describe('startPayload', () => {
  it('reads the payload of /start and /start@bot, nothing else', () => {
    expect(startPayload('/start abc_-1')).toBe('abc_-1');
    expect(startPayload('/start@dozor_bot abc')).toBe('abc');
    expect(startPayload('/start   abc  ')).toBe('abc');
    for (const text of [undefined, '', '/start', '/start ', '/startabc', '/start a b', ' /start abc', '/stop abc', '/START abc', `/start ${'a'.repeat(101)}`, `/start ${'a'.repeat(200)}`, '/start\nabc']) {
      expect(startPayload(text), String(text).slice(0, 30)).toBeNull();
    }
  });
});

describe('linkTelegram before the database', () => {
  it('answers nothing (ignored) and opens no scope: a company bot, a group, a bot, another chat, no sender, a bare /start, a bad id', async () => {
    for (const over of [
      { bot: '01890000-0000-7000-8000-0000000000aa' },
      { chatType: 'group', chatId: -100500 },
      { chatType: 'supergroup', chatId: TG },
      { chatType: 'channel' },
      { fromBot: true },
      { chatId: TG + 1 },
      { fromId: null },
      { text: '/start' },
      { text: undefined },
      { text: 'hello' },
      { fromId: -5, chatId: -5 },
      { fromId: 0, chatId: 0 },
      { fromId: 2 ** 53, chatId: 2 ** 53 },
      { fromId: Number.NaN, chatId: Number.NaN },
    ] satisfies Partial<LinkMessage>[]) {
      const { scopes, opened } = noScopes();
      expect(await linkTelegram({ scopes, keyring: KEYRING, now: NOW }, message(over), 'shared'), JSON.stringify(over)).toBe('ignored');
      expect(opened).toEqual([]);
    }
  });

  it('a forged, malformed or expired code is refused without opening a scope', async () => {
    const cases: [string, Date, string][] = [
      [`/start ${code(FORGER)}`, NOW, 'invalid'],
      ['/start not-a-code', NOW, 'invalid'],
      [`/start ${code()}x`, NOW, 'invalid'],
      [`/start ${code()}`, new Date(NOW.getTime() + TELEGRAM_LINK_TTL_MS), 'expired'],
      [`/start ${code()}`, new Date(Number.NaN), 'invalid'],
    ];
    for (const [text, now, expected] of cases) {
      const { scopes, opened } = noScopes();
      expect(await linkTelegram({ scopes, keyring: KEYRING, now }, message({ text }), 'shared'), text.slice(0, 20)).toBe(expected);
      expect(opened).toEqual([]);
    }
  });

  it('a valid code opens the account scope of the person it names (and nothing before it)', async () => {
    const seen: string[] = [];
    const scopes = { user: (userId: string) => (seen.push(userId), Promise.reject(new Error('stop here'))) };
    await expect(linkTelegram({ scopes, keyring: KEYRING, now: NOW }, message(), 'shared')).rejects.toThrow('stop here');
    expect(seen).toEqual([USER]);
  });
});

describe('the link settings', () => {
  it('the life of a link is positive and within the bound of its code', () => {
    expect(TELEGRAM_LINK_TTL_MS).toBeGreaterThan(0);
    expect(TELEGRAM_LINK_TTL_MS).toBeLessThanOrEqual(TELEGRAM_LINK_MAX_TTL_MS);
  });

  it('answers in Russian, in English for an English Telegram, within the 200 characters of the contract', () => {
    expect(linkText('linked', undefined)).toBe('Telegram подключён к вашему аккаунту Dozor');
    expect(linkText('linked', 'en-US')).toBe('Telegram is now connected to your Dozor account');
    for (const result of ['linked', 'already', 'invalid', 'expired', 'used', 'superseded'] as const) {
      for (const language of ['ru', 'en', 'de']) expect(linkText(result, language).length).toBeLessThanOrEqual(200);
    }
  });
});
