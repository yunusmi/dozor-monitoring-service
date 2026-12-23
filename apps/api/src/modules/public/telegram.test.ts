// Unit tests of status subscriptions by Telegram and webhook (T-381) that need no database: the code of the bot link, what a /start is
// read as before any scope is opened, the answers in the chat, the webhook URL and the outbox row the worker reads. The database flows
// are in subscriptions.integration.ts.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readStatusMessage } from '../../../../worker/src/notifier/status/payload.ts';
import { ApiError } from '../../app/index.ts';
import { RateLimiter } from '../../app/rate-limit.ts';
import { decodeChatProof, issueChatProof } from '../telegram/chat-proof.ts';
import { hostKeys, webhookSubscriptionPayload, webhookTarget } from './public.controller.ts';
import {
  decodeTelegramCode,
  issueTelegramCode,
  pendingValue,
  type StartAnswer,
  type StartDeps,
  type StartMessage,
  StatusTelegram,
  shownPageName,
  startText,
  TELEGRAM_CODE_LENGTH,
} from './telegram.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const PAGE = '01890000-0000-7000-8000-000000000002';
const SUB = '01890000-0000-7000-8000-000000000003';
const NOW = new Date(Date.UTC(2026, 11, 23, 12, 0, 0));

describe('the code of the bot link', () => {
  it('60 characters Telegram takes, the company and the subscriber read back, only the hash stored, random each time', () => {
    const a = issueTelegramCode(ORG, SUB);
    const b = issueTelegramCode(ORG, SUB);
    const code = a.code.expose();
    expect(code).toMatch(/^[A-Za-z0-9_-]{60}$/);
    expect(code).toHaveLength(TELEGRAM_CODE_LENGTH);
    expect(code).not.toBe(b.code.expose());
    expect(a.hash).toHaveLength(32);
    expect(decodeTelegramCode(code)).toEqual({ orgId: ORG, subscriberId: SUB, hash: a.hash });
    // the code never shows in a log
    expect(JSON.stringify({ c: a.code })).not.toContain(code);
  });

  it('a chat proof, an account link, another spelling or any text is not ours, and ours is not a chat proof', () => {
    const proof = issueChatProof(ORG, SUB, NOW.getTime()).code.expose();
    expect(decodeTelegramCode(proof)).toBeNull();
    expect(decodeChatProof(issueTelegramCode(ORG, SUB).code.expose())).toBeNull();
    const code = issueTelegramCode(ORG, SUB).code.expose();
    // a changed secret character reads, but its hash is another one (it never matches the stored hash)
    const last = code.at(-1) === 'A' ? 'B' : 'A';
    expect(decodeTelegramCode(`${code.slice(0, -1)}${last}`)?.hash.equals(decodeTelegramCode(code)?.hash ?? Buffer.alloc(0))).toBe(false);
    for (const bad of ['', 'x'.repeat(59), `${code}A`, code.replace(/^./, '+'), 'hello']) expect(decodeTelegramCode(bad)).toBeNull();
  });

  it('refuses ids that are not uuids and short randomness', () => {
    expect(() => issueTelegramCode('x', SUB)).toThrow();
    expect(() => issueTelegramCode(ORG, SUB, () => randomBytes(11))).toThrow();
    expect(pendingValue(SUB)).toBe(`pending:${SUB}`);
  });
});

describe('a /start before any scope is opened', () => {
  const noDatabase: StartDeps = { scopes: { tenant: () => Promise.reject(new Error('no scope may be opened')) }, now: NOW, botUsername: 'dozor_bot' };
  const code = issueTelegramCode(ORG, SUB).code.expose();
  const message = (over: Partial<StartMessage> = {}): StartMessage => ({
    sharedBot: true,
    text: `/start ${code}`,
    fromId: 42,
    fromBot: false,
    chatId: 42,
    chatType: 'private',
    forwarded: false,
    ...over,
  });
  const telegram = (limit = 5): StatusTelegram => new StatusTelegram(10, new RateLimiter({ limit, windowMs: 3_600_000 }));

  it('not our code: ignored (the chat proof and the account link read it), nothing counted', async () => {
    const t = telegram(1);
    for (const text of ['/start', 'hello', `/start ${issueChatProof(ORG, SUB, NOW.getTime()).code.expose()}`, `/start@other_bot ${code}`, undefined]) {
      expect(await t.confirm(noDatabase, message({ text }))).toEqual({ result: 'ignored' });
    }
    expect(await t.confirm(noDatabase, message({ sharedBot: false }))).toEqual({ result: 'ignored' });
  });

  it('our code outside the private chat of a person: refused, no answer, nothing counted', async () => {
    const t = telegram(1);
    for (const over of [
      { chatType: 'group', chatId: -100 },
      { chatType: 'supergroup', chatId: -1001 },
      { chatType: 'channel', chatId: -1002, fromId: null },
      { fromBot: true },
      { forwarded: true },
      { fromId: 43 },
      { fromId: null },
    ] satisfies Partial<StartMessage>[]) {
      expect(await t.confirm(noDatabase, message(over))).toEqual({ result: 'refused' });
    }
  });

  it('per chat: at the limit the next code of that chat is refused before the database; another chat is not', async () => {
    const t = telegram(1);
    const opened: string[] = [];
    const deps: StartDeps = { ...noDatabase, scopes: { tenant: (orgId) => (opened.push(orgId), Promise.reject(new Error('stop here'))) } };
    await expect(t.confirm(deps, message())).rejects.toThrow('stop here');
    expect(await t.confirm(deps, message())).toEqual({ result: 'limited' });
    expect(opened).toEqual([ORG]);
    await expect(t.confirm(deps, message({ chatId: 77, fromId: 77 }))).rejects.toThrow('stop here');
    // `/start@<our bot> <code>` is read like the plain form
    await expect(telegram().confirm(deps, message({ text: `/start@Dozor_Bot ${code}` }))).rejects.toThrow('stop here');
  });
});

describe('the answer in the chat', () => {
  const answers: StartAnswer[] = [
    { result: 'subscribed', page: '😀'.repeat(200) },
    { result: 'updated', page: 'n'.repeat(200) },
    { result: 'invalid' },
    { result: 'expired' },
    { result: 'full' },
    { result: 'limited' },
    { result: 'unavailable' },
    { result: 'changed' },
  ];

  it('every answer fits the 200 characters of the webhook answer, in Russian and English', () => {
    for (const answer of answers) {
      for (const language of [undefined, 'ru', 'en', 'en-US', 'de']) expect(startText(answer, language).length).toBeLessThanOrEqual(200);
    }
    expect(startText({ result: 'expired' }, 'en')).toMatch(/expired/);
    expect(startText({ result: 'expired' }, 'de')).toMatch(/устарела/);
  });

  it('the page name is one clean line: no control, bidi or zero-width characters, at most 40 code points; blank shows Status', () => {
    expect(shownPageName('A\u202Ecme\r\n\u200BCo')).toBe('A cme Co');
    expect(Array.from(shownPageName('😀'.repeat(60)))).toHaveLength(40);
    expect(startText({ result: 'subscribed', page: '\u200B\u0000' }, 'en')).toContain('"Status"');
  });
});

describe('the webhook URL and its outbox row', () => {
  it('the normal form without the fragment; credentials, other schemes and garbage are refused as validation_failed', () => {
    expect(webhookTarget('https://Hooks.Example.com:443/a/../b?x=1#frag')).toEqual({ url: 'https://hooks.example.com/b?x=1', host: 'hooks.example.com' });
    // review I-1: final dots dropped, so a spelling with them is the same URL and the same limit key
    expect(webhookTarget('https://HOOKS.example.com./x')).toEqual({ url: 'https://hooks.example.com/x', host: 'hooks.example.com' });
    expect(webhookTarget('http://hooks.example.com..:8080/x')).toEqual({ url: 'http://hooks.example.com:8080/x', host: 'hooks.example.com' });
    expect(webhookTarget('https://10.0.0.1./x').host).toBe('10.0.0.1');
    expect(webhookTarget('https://[::1]/x').host).toBe('[::1]');
    const keys = hostKeys(PAGE, 'hooks.example.com');
    expect(keys.perPage).not.toBe(keys.all);
    expect(hostKeys(SUB, 'hooks.example.com').all).toBe(keys.all);
    expect(hostKeys(SUB, 'hooks.example.com').perPage).not.toBe(keys.perPage);
    expect(hostKeys(PAGE, 'other.example.com').all).not.toBe(keys.all);
    for (const bad of ['ftp://a.example/', 'https://u:p@a.example/', 'not a url', 'https://', 'https://./x', 'https://../x']) {
      let error: unknown = null;
      try {
        webhookTarget(bad);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ApiError);
    }
  });

  it('the row of a confirmation is one the worker reads; ids and the time only, never a token or a secret', () => {
    const confirm = webhookSubscriptionPayload(PAGE, SUB, 'confirm', NOW.getTime());
    expect(readStatusMessage(confirm)).toEqual({ kind: 'status_delivery', payload: confirm });
    expect(confirm).toEqual({
      v: 1,
      source: 'delivery',
      parent: `subscription:${SUB}:${String(NOW.getTime())}`,
      pageId: PAGE,
      subscriberId: SUB,
      subject: { type: 'webhook_confirm', issuedAt: NOW.getTime() },
    });
    const manage = webhookSubscriptionPayload(PAGE, SUB, 'manage', NOW.getTime());
    expect(readStatusMessage(manage)?.kind).toBe('status_delivery');
    expect(manage['subject']).toEqual({ type: 'webhook_manage' });
  });
});
