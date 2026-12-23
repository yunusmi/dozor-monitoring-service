// The code of a channel on the shared bot and the proof in the config (T-372): form, binding, what survives a channel change, and the
// cases the webhook answers before any database access. The database flow is in chat-proof.integration.ts.
import { signTelegramLinkCode } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { describe, expect, it } from 'vitest';
import { KEY } from '../../../test/support.ts';
import {
  CHAT_PROOF_CODE_LENGTH,
  CHAT_PROOF_MAX_ATTEMPTS,
  CHAT_PROOF_TTL_MS,
  type ChatMessage,
  type ChatProofDeps,
  carryChatProof,
  chatConfirmed,
  chatProofState,
  chatProofText,
  chatTitle,
  confirmChat,
  decodeChatProof,
  issueChatProof,
  MAX_CHAT_TITLE,
  readChatProof,
  withChatProof,
  withoutChatProof,
} from './chat-proof.ts';

const ORG = '0190a000-0000-7000-8000-0000000000aa';
const CHANNEL = '0190a000-0000-7000-8000-0000000000bb';
const NOW = Date.UTC(2026, 11, 23, 12, 0);
const CHAT = '-1001234567890';

describe('the code of a channel', () => {
  it('is 60 characters of base64url that name the company and the channel; only its hash is kept, with the expiry', () => {
    const issued = issueChatProof(ORG.toUpperCase(), CHANNEL, NOW);
    const code = issued.code.expose();
    expect(code).toMatch(/^[A-Za-z0-9_-]{60}$/);
    expect(code).toHaveLength(CHAT_PROOF_CODE_LENGTH);
    expect(issued.pending.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.pending).toEqual({ hash: issued.pending.hash, expiresAtMs: NOW + CHAT_PROOF_TTL_MS, attempts: 0 });
    expect(issued.pending.hash).not.toContain(code);
    expect(String(issued.code)).not.toContain(code);
    expect(decodeChatProof(code)).toEqual({ orgId: ORG, channelId: CHANNEL, hash: issued.pending.hash });
  });

  it('is random: two codes of one channel differ and so do their hashes', () => {
    const a = issueChatProof(ORG, CHANNEL, NOW);
    const b = issueChatProof(ORG, CHANNEL, NOW);
    expect(a.code.expose()).not.toBe(b.code.expose());
    expect(a.pending.hash).not.toBe(b.pending.hash);
  });

  it('binds its secret to the company and the channel: the same secret for another channel has another hash', () => {
    const secret = Buffer.alloc(12, 7);
    const one = issueChatProof(ORG, CHANNEL, NOW, () => secret);
    const other = issueChatProof(ORG, '0190a000-0000-7000-8000-0000000000cc', NOW, () => secret);
    const company = issueChatProof('0190a000-0000-7000-8000-0000000000dd', CHANNEL, NOW, () => secret);
    expect(new Set([one.pending.hash, other.pending.hash, company.pending.hash]).size).toBe(3);
  });

  it('refuses a missing time, too few random bytes and ids that are not uuids', () => {
    expect(() => issueChatProof(ORG, CHANNEL, Number.NaN)).toThrow();
    expect(() => issueChatProof(ORG, CHANNEL, 0)).toThrow();
    expect(() => issueChatProof(ORG, CHANNEL, NOW, () => Buffer.alloc(11))).toThrow();
    expect(() => issueChatProof('not-a-uuid', CHANNEL, NOW)).toThrow();
  });

  it('is told from anything else: a link code of an account, a wrong length or format byte, other characters, a second spelling', () => {
    const code = issueChatProof(ORG, CHANNEL, NOW).code.expose();
    const link = signTelegramLinkCode(parseKeyring(KEY), { userId: ORG, nowMs: NOW, ttlMs: 60_000 }).code.expose();
    expect(link).toHaveLength(60);
    expect(decodeChatProof(link)).toBeNull();
    expect(decodeChatProof(code.slice(0, 59))).toBeNull();
    expect(decodeChatProof(`${code}A`)).toBeNull();
    expect(decodeChatProof(`${code.slice(0, 59)}+`)).toBeNull();
    expect(decodeChatProof('')).toBeNull();
    const bytes = Buffer.from(code, 'base64url');
    bytes[0] = 0x31;
    expect(decodeChatProof(bytes.toString('base64url'))).toBeNull();
    // the last character of 45 bytes carries no dropped bits, so every code has one spelling; a changed last character is another code
    const last = code.at(-1) === 'A' ? 'B' : 'A';
    const changed = decodeChatProof(`${code.slice(0, 59)}${last}`);
    expect(changed?.hash).not.toBe(decodeChatProof(code)?.hash);
  });
});

describe('the proof in the config', () => {
  const pending = { hash: 'a'.repeat(64), expiresAtMs: NOW + CHAT_PROOF_TTL_MS, attempts: 1 };
  const confirmed = { chatId: CHAT, atMs: NOW - 1000, title: 'Ops', type: 'supergroup' };

  it('is written and read back in the form the worker reads (chat_proof.confirmed.chat_id)', () => {
    const config = withChatProof({ chat_id: CHAT, topic_id: 5 }, { pending, confirmed });
    expect(config).toEqual({
      chat_id: CHAT,
      topic_id: 5,
      chat_proof: {
        pending: { hash: 'a'.repeat(64), expires_at: NOW + CHAT_PROOF_TTL_MS, attempts: 1 },
        confirmed: { chat_id: CHAT, at: NOW - 1000, title: 'Ops', type: 'supergroup' },
      },
    });
    expect(readChatProof(config)).toEqual({ pending, confirmed });
    expect(chatConfirmed(config)).toBe(true);
    expect(withChatProof(config, { pending: null, confirmed: null })).toEqual({ chat_id: CHAT, topic_id: 5 });
    expect(withoutChatProof(config)).toEqual({ chat_id: CHAT, topic_id: 5 });
  });

  it('reads a part of another form as absent: nothing malformed is ever confirmed', () => {
    const odd: unknown[] = [
      null,
      'x',
      [],
      { chat_proof: null },
      { chat_proof: [] },
      { chat_proof: { confirmed: { chat_id: Number(CHAT), at: NOW } } },
      { chat_proof: { confirmed: { chat_id: '@ops_chat', at: NOW } } },
      { chat_proof: { confirmed: { chat_id: '-0', at: NOW } } },
      { chat_proof: { confirmed: { chat_id: CHAT, at: Number.NaN } } },
      { chat_proof: { confirmed: { chat_id: CHAT } } },
    ];
    for (const config of odd) {
      expect(readChatProof(config).confirmed).toBeNull();
      expect(chatConfirmed(config)).toBe(false);
    }
    const pendings: unknown[] = [
      { hash: 'A'.repeat(64), expires_at: NOW, attempts: 0 },
      { hash: 'a'.repeat(63), expires_at: NOW, attempts: 0 },
      { hash: 'a'.repeat(64), expires_at: '1', attempts: 0 },
      { hash: 'a'.repeat(64), expires_at: NOW, attempts: -1 },
      { hash: 'a'.repeat(64), expires_at: NOW, attempts: 0.5 },
      { hash: 'a'.repeat(64), expires_at: NOW, attempts: CHAT_PROOF_MAX_ATTEMPTS },
      { hash: 'a'.repeat(64), expires_at: NOW },
    ];
    for (const p of pendings) expect(readChatProof({ chat_proof: { pending: p } }).pending).toBeNull();
  });

  it('reads the title and the type of the confirmed chat as shown text only: an odd one is cleaned or null, the chat stays confirmed', () => {
    const stored = (over: Record<string, unknown>) => ({ chat_id: CHAT, chat_proof: { confirmed: { chat_id: CHAT, at: NOW, ...over } } });
    expect(readChatProof(stored({})).confirmed).toEqual({ chatId: CHAT, atMs: NOW, title: null, type: null });
    expect(readChatProof(stored({ title: 5, type: 'private' })).confirmed).toEqual({ chatId: CHAT, atMs: NOW, title: null, type: null });
    expect(readChatProof(stored({ title: '\u202eevil\u0000 ', type: 'channel' })).confirmed).toEqual({ chatId: CHAT, atMs: NOW, title: 'evil', type: 'channel' });
    expect(chatConfirmed(stored({ title: 5 }))).toBe(true);
  });

  it('is confirmed only while the stored chat is the confirmed one', () => {
    expect(chatConfirmed(withChatProof({ chat_id: CHAT }, { pending: null, confirmed }))).toBe(true);
    expect(chatConfirmed(withChatProof({ chat_id: '-100999' }, { pending: null, confirmed }))).toBe(false);
    expect(chatConfirmed(withChatProof({ chat_id: CHAT }, { pending, confirmed: null }))).toBe(false);
    expect(chatConfirmed({ chat_id: CHAT })).toBe(false);
  });

  describe('a change of the channel (PATCH with a config)', () => {
    const stored = withChatProof({ chat_id: CHAT, topic_id: 5 }, { pending, confirmed });

    it('keeps the confirmed chat and the pending code while the chat id stays (a new topic, the same chat)', () => {
      expect(carryChatProof(stored, { chat_id: CHAT, topic_id: 9 })).toEqual(withChatProof({ chat_id: CHAT, topic_id: 9 }, { pending, confirmed }));
    });

    it('drops the confirmed chat when the chat id moves (somebody else\'s chat id typed in is never confirmed); the code stays', () => {
      const moved = carryChatProof(stored, { chat_id: '-100999' });
      expect(moved).toEqual(withChatProof({ chat_id: '-100999' }, { pending, confirmed: null }));
      expect(chatConfirmed(moved)).toBe(false);
    });

    it('keeps no proof for a channel that gets a bot of its own', () => {
      expect(carryChatProof(stored, { chat_id: CHAT, bot_token: { secret: 'bot' } })).toEqual({ chat_id: CHAT, bot_token: { secret: 'bot' } });
    });

    it('a channel that had no proof gets none', () => {
      expect(carryChatProof({ chat_id: CHAT }, { chat_id: CHAT })).toEqual({ chat_id: CHAT });
      expect(carryChatProof(null, { chat_id: CHAT })).toEqual({ chat_id: CHAT });
    });
  });

  it('lists the state: confirmed, when, which chat, and the expiry of a code that still works (none exactly at its expiry)', () => {
    const config = withChatProof({ chat_id: CHAT }, { pending, confirmed });
    expect(chatProofState(CHANNEL, config, NOW)).toEqual({
      channel_id: CHANNEL,
      confirmed: true,
      confirmed_at: new Date(NOW - 1000).toISOString(),
      chat_title: 'Ops',
      chat_type: 'supergroup',
      code_expires_at: new Date(NOW + CHAT_PROOF_TTL_MS).toISOString(),
    });
    expect(chatProofState(CHANNEL, config, NOW + CHAT_PROOF_TTL_MS - 1)['code_expires_at']).not.toBeNull();
    expect(chatProofState(CHANNEL, config, NOW + CHAT_PROOF_TTL_MS)['code_expires_at']).toBeNull();
    expect(chatProofState(CHANNEL, { chat_id: '-100999', chat_proof: { confirmed: { chat_id: CHAT, at: NOW, title: 'Ops', type: 'group' } } }, NOW)).toEqual({
      channel_id: CHANNEL,
      confirmed: false,
      confirmed_at: null,
      chat_title: null,
      chat_type: null,
      code_expires_at: null,
    });
  });
});

describe('the title of a chat (chosen by whoever owns the chat)', () => {
  it('loses control, bidi, zero-width, separator and lone surrogate characters, keeps letters, emoji and one space between words', () => {
    expect(chatTitle('Ops  team')).toBe('Ops team');
    expect(chatTitle('Деж\u200bурные\u202e moc\u2066\u2069')).toBe('Дежурные moc');
    expect(chatTitle('a\u0007b\u2028c\u2029d\r\ne\tf\u0000')).toBe('ab c d e f');
    expect(chatTitle('x\ud800y')).toBe('xy');
    expect(chatTitle('🚨 Alerts')).toBe('🚨 Alerts');
  });

  it('is null for nothing left or no string, and cut to 64 code points with an ellipsis', () => {
    for (const raw of [undefined, null, 5, '', '   ', '\u202e\u200b']) expect(chatTitle(raw)).toBeNull();
    expect(chatTitle('a'.repeat(MAX_CHAT_TITLE))).toBe('a'.repeat(MAX_CHAT_TITLE));
    const long = chatTitle('🚨'.repeat(200));
    expect(Array.from(long ?? '')).toHaveLength(MAX_CHAT_TITLE);
    expect(long?.endsWith('…')).toBe(true);
    expect((long ?? '').length).toBeLessThanOrEqual(128);
  });
});

describe('the webhook before the database', () => {
  const code = issueChatProof(ORG, CHANNEL, NOW).code.expose();
  /** A scope must never be opened in these cases. */
  const deps: ChatProofDeps = {
    scopes: { tenant: () => Promise.reject(new Error('no scope may be opened')) },
    now: new Date(NOW),
    botUsername: 'Dozor_bot',
  };
  const message = (over: Partial<ChatMessage>): ChatMessage => ({
    bot: 'shared',
    text: `/start@dozor_bot ${code}`,
    fromBot: false,
    chatId: -100777,
    chatType: 'supergroup',
    chatTitle: 'Ops',
    forwarded: false,
    ...over,
  });

  it('ignores what is not a code of a channel, and anything on the path of a company bot', async () => {
    for (const text of [undefined, '', '/start', 'hello', `/start ${code.slice(1)}`, `/help ${code}`, `${code}`, `/start ${code} more`, `/start ${'x'.repeat(300)}`]) {
      expect(await confirmChat(deps, message({ text }), 'shared')).toEqual({ result: 'ignored' });
    }
    expect(await confirmChat(deps, message({ bot: CHANNEL }), 'shared')).toEqual({ result: 'ignored' });
  });

  it('ignores `/start@<another bot> <code>`, and every `/start@…` while the server has no bot username', async () => {
    for (const text of [`/start@other_bot ${code}`, `/start@dozor_bot2 ${code}`, `/start@dozor ${code}`]) {
      expect(await confirmChat(deps, message({ text }), 'shared'), text.slice(0, 20)).toEqual({ result: 'ignored' });
    }
    expect(await confirmChat({ ...deps, botUsername: null }, message({}), 'shared')).toEqual({ result: 'ignored' });
  });

  it('refuses a forwarded post or an automatic forward of a linked channel before the database (no attempt is used)', async () => {
    expect(await confirmChat(deps, message({ forwarded: true }), 'shared')).toEqual({ result: 'refused' });
    expect(await confirmChat(deps, message({ forwarded: true, chatType: 'private', chatId: 7001 }), 'shared')).toEqual({ result: 'refused' });
  });

  it('answers a code in a private chat with a hint and uses nothing; refuses a bot, a chat of another kind and an impossible id', async () => {
    expect(await confirmChat(deps, message({ chatType: 'private', chatId: 7001 }), 'shared')).toEqual({ result: 'private' });
    expect(await confirmChat(deps, message({ fromBot: true }), 'shared')).toEqual({ result: 'refused' });
    expect(await confirmChat(deps, message({ chatType: 'sender' }), 'shared')).toEqual({ result: 'refused' });
    expect(await confirmChat(deps, message({ chatId: 0 }), 'shared')).toEqual({ result: 'refused' });
    expect(await confirmChat(deps, message({ chatId: 1.5 }), 'shared')).toEqual({ result: 'refused' });
  });

  it('accepts `/start <code>` without the bot name too (a code typed by hand), and the bot name in any letter case', async () => {
    const opened: string[] = [];
    const spy: ChatProofDeps = {
      scopes: {
        tenant: (orgId) => {
          opened.push(orgId);
          return Promise.reject(new Error('the scope of the company'));
        },
      },
      now: new Date(NOW),
      botUsername: 'Dozor_bot',
    };
    for (const text of [`/start ${code}`, `/start@dozor_bot ${code}`, `/start@DOZOR_BOT ${code}`]) {
      await expect(confirmChat(spy, message({ text }), 'shared')).rejects.toThrow('the scope of the company');
    }
    await expect(confirmChat({ ...spy, botUsername: null }, message({ text: `/start ${code}` }), 'shared')).rejects.toThrow('the scope of the company');
    expect(opened).toEqual([ORG, ORG, ORG, ORG]);
  });
});

describe('the answers in the chat', () => {
  it('Russian first, English for an English Telegram; the company is named only when the chat is confirmed', () => {
    expect(chatProofText({ result: 'confirmed', company: 'Acme' }, undefined)).toBe('Dozor: этот чат подключён к уведомлениям компании «Acme»');
    expect(chatProofText({ result: 'confirmed', company: 'Acme' }, 'en-US')).toBe('Dozor: this chat now receives the notifications of «Acme»');
    expect(chatProofText({ result: 'expired' }, 'ru')).toBe('Код подтверждения устарел. Получите новый в настройках канала Dozor');
    expect(chatProofText({ result: 'private' }, 'en')).toBe('This code confirms a group or a channel: add the bot there and send the code there');
    for (const result of ['confirmed', 'expired', 'private'] as const) {
      for (const language of ['ru', 'en']) expect(chatProofText({ result, company: 'x'.repeat(60) }, language).length).toBeLessThanOrEqual(200);
    }
  });
});
