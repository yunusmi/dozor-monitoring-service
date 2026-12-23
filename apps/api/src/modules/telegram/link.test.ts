// The /start of a Telegram link before the database (T-302): which messages are read at all, and that a forged or expired code never
// opens a scope. The ledger, the upsert and the audit are tested against the database in link.integration.ts.
import { randomBytes } from 'node:crypto';
import { signTelegramLinkCode, TELEGRAM_LINK_MAX_TTL_MS } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { describe, expect, it } from 'vitest';
import {
  type LinkMessage,
  linkTelegram,
  linkText,
  maskEmail,
  startPayload,
  TELEGRAM_LINK_TTL_MS,
  TELEGRAM_MOVED_KIND,
  TELEGRAM_MOVED_LOCALE,
  telegramMovedPayload,
} from './link.ts';

const KEYRING = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const FORGER = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const USER = '01890000-0000-7000-8000-000000000003';
const NOW = new Date(Date.UTC(2026, 11, 15, 10, 0, 0));
const TG = 7001;
const BOT = 'dozor_bot';

/** Scopes that record whether the account scope was opened, and never open one. */
function noScopes(): { scopes: { user: () => Promise<never> }; opened: string[] } {
  const opened: string[] = [];
  return { opened, scopes: { user: () => (opened.push('user'), Promise.reject(new Error('no database in this test'))) } };
}

const code = (keyring = KEYRING, nowMs = NOW.getTime()) => signTelegramLinkCode(keyring, { userId: USER, nowMs, ttlMs: TELEGRAM_LINK_TTL_MS }).code.expose();
const message = (over: Partial<LinkMessage> = {}): LinkMessage => ({ bot: 'shared', text: `/start ${code()}`, fromId: TG, fromBot: false, chatId: TG, chatType: 'private', ...over });

describe('startPayload', () => {
  it('reads the payload of /start and /start@<the shared bot>, nothing else', () => {
    expect(startPayload('/start abc_-1', BOT)).toBe('abc_-1');
    expect(startPayload('/start@dozor_bot abc', BOT)).toBe('abc');
    expect(startPayload('/start   abc  ', BOT)).toBe('abc');
    for (const text of [undefined, '', '/start', '/start ', '/startabc', '/start a b', ' /start abc', '/stop abc', '/START abc', `/start ${'a'.repeat(101)}`, `/start ${'a'.repeat(200)}`, '/start\nabc']) {
      expect(startPayload(text, BOT), String(text).slice(0, 30)).toBeNull();
    }
  });

  it('reads /start@<bot> only for the configured bot, letter case ignored; a command for another bot of the chat is not ours', () => {
    expect(startPayload('/start@DOZOR_BOT abc', BOT)).toBe('abc');
    expect(startPayload('/start@Dozor_Bot abc', 'dozor_bot')).toBe('abc');
    for (const text of ['/start@other_bot abc', '/start@dozor_bot2 abc', '/start@dozor_bo abc', '/start@ abc', '/start@dozor_bot@x abc']) {
      expect(startPayload(text, BOT), text).toBeNull();
    }
    // no TELEGRAM_BOT_USERNAME: only the plain form
    expect(startPayload('/start abc', null)).toBe('abc');
    expect(startPayload('/start@dozor_bot abc', null)).toBeNull();
  });

  it('a link code in `/start@<another bot>` opens no scope', async () => {
    const { scopes, opened } = noScopes();
    expect(await linkTelegram({ scopes, keyring: KEYRING, now: NOW, botUsername: BOT }, message({ text: `/start@other_bot ${code()}` }), 'shared')).toEqual({ result: 'ignored' });
    expect(opened).toEqual([]);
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
      expect(await linkTelegram({ scopes, keyring: KEYRING, now: NOW, botUsername: BOT }, message(over), 'shared'), JSON.stringify(over)).toEqual({ result: 'ignored' });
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
      expect(await linkTelegram({ scopes, keyring: KEYRING, now, botUsername: BOT }, message({ text }), 'shared'), text.slice(0, 20)).toEqual({ result: expected });
      expect(opened).toEqual([]);
    }
  });

  it('a valid code opens the account scope of the person it names (and nothing before it)', async () => {
    const seen: string[] = [];
    const scopes = { user: (userId: string) => (seen.push(userId), Promise.reject(new Error('stop here'))) };
    await expect(linkTelegram({ scopes, keyring: KEYRING, now: NOW, botUsername: BOT }, message(), 'shared')).rejects.toThrow('stop here');
    expect(seen).toEqual([USER]);
  });
});

describe('the link settings', () => {
  it('the life of a link is positive and within the bound of its code', () => {
    expect(TELEGRAM_LINK_TTL_MS).toBeGreaterThan(0);
    expect(TELEGRAM_LINK_TTL_MS).toBeLessThanOrEqual(TELEGRAM_LINK_MAX_TTL_MS);
  });

  it('answers in Russian, in English for an English Telegram; a link names the account, a refusal names none', () => {
    const account = 'i***@e***.com';
    expect(linkText({ result: 'linked', account }, undefined)).toBe('Telegram подключён к аккаунту Dozor i***@e***.com');
    expect(linkText({ result: 'already', account }, 'ru')).toBe('Этот Telegram уже подключён к аккаунту Dozor i***@e***.com');
    expect(linkText({ result: 'linked', account }, 'en-US')).toBe('Telegram is now connected to the Dozor account i***@e***.com');
    expect(linkText({ result: 'already', account }, 'EN')).toBe('This Telegram is already connected to the Dozor account i***@e***.com');
    expect(linkText({ result: 'used' }, 'de')).toBe('Ссылка уже использована. Получите новую в профиле Dozor');
    for (const result of ['invalid', 'expired', 'used', 'superseded', 'needs_company'] as const) {
      for (const language of ['ru', 'en', undefined]) expect(linkText({ result }, language)).not.toMatch(/@|\*/);
    }
  });

  it('a Telegram of another account is not moved to an account without a company (T-425): its own answer, Russian first', () => {
    expect(linkText({ result: 'needs_company' }, undefined)).toBe(
      'Этот Telegram уже привязан к другому аккаунту Dozor. Чтобы перенести его, сначала создайте компанию или вступите в неё',
    );
    expect(linkText({ result: 'needs_company' }, 'en')).toBe('This Telegram is already linked to another Dozor account. To move it, first create or join a company');
  });

  it('every answer stays within the 200 characters of the contract, for the longest address users.email allows', () => {
    // 254 characters, astral first characters (two UTF-16 units each), a top-level domain of exactly the longest shown length
    const longest = `😀${'a'.repeat(100)}@😀${'b'.repeat(124)}.${'c'.repeat(24)}`;
    expect(longest.length).toBeLessThanOrEqual(256);
    const account = maskEmail(longest);
    expect(account.length).toBeLessThanOrEqual(36);
    for (const answer of [
      { result: 'linked', account },
      { result: 'already', account },
      { result: 'invalid' },
      { result: 'expired' },
      { result: 'used' },
      { result: 'superseded' },
      { result: 'needs_company' },
    ] as const) {
      for (const language of ['ru', 'en', 'de']) expect(linkText(answer, language).length).toBeLessThanOrEqual(200);
    }
  });
});

describe('maskEmail', () => {
  it('shows the first character of the local part and of the domain, and the top-level domain', () => {
    expect(maskEmail('ivan.petrov@example.com')).toBe('i***@e***.com');
    expect(maskEmail('a@b.ru')).toBe('a***@b***.ru');
    expect(maskEmail('Анна@почта.рф')).toBe('А***@п***.рф');
    expect(maskEmail('x@mail.co.uk')).toBe('x***@m***.uk');
    expect(maskEmail('9@1.io')).toBe('9***@1***.io');
    // the last @ splits (a quoted local part may hold one)
    expect(maskEmail('"a@b"@corp.example')).toBe('***@c***.example');
  });

  it('never shows more than one character of each part, whatever the length', () => {
    const masked = maskEmail(`${'q'.repeat(64)}@${'w'.repeat(180)}.org`);
    expect(masked).toBe('q***@w***.org');
  });

  it('leaves out a top-level domain that is too long, empty or not letters and digits; exactly 24 is shown', () => {
    expect(maskEmail(`a@b.${'c'.repeat(24)}`)).toBe(`a***@b***.${'c'.repeat(24)}`);
    expect(maskEmail(`a@b.${'c'.repeat(25)}`)).toBe('a***@b***');
    expect(maskEmail('a@localhost')).toBe('a***@l***');
    expect(maskEmail('a@example.')).toBe('a***@e***');
    expect(maskEmail('a@[10.0.0.1]')).toBe('a***@***');
    expect(maskEmail('a@b.c\u202eom')).toBe('a***@b***');
  });

  it('shows no control, bidi or punctuation character as the first one', () => {
    expect(maskEmail('\u202eevil@\u200bexample.com')).toBe('***@***.com');
    expect(maskEmail('.dot@-host.net')).toBe('***@***.net');
  });

  it('a value that is no address (the CHECK of users.email refuses it) shows only the mask', () => {
    for (const value of ['', 'plain', '@example.com', 'name@', '@']) expect(maskEmail(value), value).toBe('***');
  });
});

describe('telegramMovedPayload (T-425)', () => {
  it('is exactly the shape of the CHECK of 0004-20 and of the worker: v 1, the recipient, Russian; no Telegram id, no other account', () => {
    expect(TELEGRAM_MOVED_KIND).toBe('telegram_moved_email');
    expect(TELEGRAM_MOVED_LOCALE).toBe('ru');
    const payload = telegramMovedPayload(USER);
    expect(payload).toStrictEqual({ v: 1, userId: USER, locale: 'ru' });
    expect(Object.keys(payload).sort()).toEqual(['locale', 'userId', 'v']);
    expect(JSON.stringify(payload)).not.toContain(String(TG));
  });
});
