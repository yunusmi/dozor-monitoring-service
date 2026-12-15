import { TELEGRAM_MAX_LENGTH } from '@dozor/core/notify';
import { describe, expect, it } from 'vitest';
import type { MessageFacts } from '../core/render.ts';
import { ACK_LABEL, builtInHtml, keyboardOf, noticeHtml, OPEN_LABEL, sendMessageBody, telegramText } from './format.ts';

const INCIDENT = '01890000-0000-7000-8000-000000000002';
const FACTS: MessageFacts = {
  event: 'critical',
  incidentNumber: 12,
  title: 'gateway <5xx> & "timeouts"',
  severity: 'critical',
  envName: 'Production',
  serviceName: 'api',
  startedAtMs: Date.UTC(2026, 11, 5, 12, 0),
  timeZone: 'Europe/Moscow',
};

describe('telegram texts', () => {
  it('the built-in text follows the locale of the facts; no locale is Russian', () => {
    const english = builtInHtml({ ...FACTS, locale: 'en' });
    expect(english.split(String.fromCharCode(10))[0]).toBe('<b>Critical incident #12: gateway &lt;5xx&gt; &amp; &quot;timeouts&quot;</b>');
    expect(english).toContain('Service: api');
    expect(telegramText({ ...FACTS, locale: 'en' }, null).text).toBe(english);
    expect(builtInHtml({ ...FACTS, locale: null })).toBe(builtInHtml(FACTS));
  });

  it('the built-in text: the subject in bold, the facts below, every value escaped for parse_mode HTML', () => {
    const html = builtInHtml(FACTS);
    expect(html.split('\n')[0]).toBe('<b>Критический инцидент #12: gateway &lt;5xx&gt; &amp; &quot;timeouts&quot;</b>');
    expect(html).toContain('Сервис: api');
    expect(html).toContain('Окружение: Production');
    expect(html).not.toMatch(/<(?!\/?b>)/);
  });

  it('a tenant template is rendered with escaped values; an unknown variable falls back to the built-in text and is reported', () => {
    const ok = telegramText(FACTS, '<b>{{service.name}}</b>: {{check.title}}');
    expect(ok).toEqual({ text: '<b>api</b>: gateway &lt;5xx&gt; &amp; &quot;timeouts&quot;', problems: [] });
    const broken = telegramText(FACTS, '{{secret.value}}');
    expect(broken.text).toBe(builtInHtml(FACTS));
    expect(broken.problems).toContain('notifier.template_unrenderable');
    expect(telegramText(FACTS, null)).toEqual({ text: builtInHtml(FACTS), problems: [] });
  });

  it('never longer than Telegram takes', () => {
    const long = builtInHtml({ ...FACTS, serviceName: 'x'.repeat(10_000) });
    // Telegram counts the visible characters (tags not counted, an entity is one character)
    const visible = long.replace(/<[^>]+>/g, '').replace(/&(?:lt|gt|amp|quot|#39);/g, '_');
    expect(visible.length).toBeLessThanOrEqual(TELEGRAM_MAX_LENGTH);
    expect(long.endsWith('</b>') || !long.includes('<b>') || long.includes('</b>')).toBe(true);
  });
});

describe('keyboard of N5', () => {
  const base = { event: 'critical', incidentStatus: 'triggered', incidentId: INCIDENT, ackData: 'A'.repeat(60), openUrlBase: 'https://app.dozor.example' } as const;

  it('«Беру» with the signed callback, «Открыть» with the incident page of the web app', () => {
    expect(keyboardOf(base)).toEqual([
      [
        { text: ACK_LABEL, callback_data: 'A'.repeat(60) },
        { text: OPEN_LABEL, url: `https://app.dozor.example/incidents/${INCIDENT}` },
      ],
    ]);
  });

  it('no «Беру» once somebody took the incident, on a recovery, or without callback data; no keyboard without anything to show', () => {
    expect(keyboardOf({ ...base, incidentStatus: 'acknowledged' })?.[0]?.map((b) => b.text)).toEqual([OPEN_LABEL]);
    expect(keyboardOf({ ...base, event: 'recovery', incidentStatus: 'resolved' })?.[0]?.map((b) => b.text)).toEqual([OPEN_LABEL]);
    expect(keyboardOf({ ...base, ackData: null })?.[0]?.map((b) => b.text)).toEqual([OPEN_LABEL]);
    expect(keyboardOf({ ...base, openUrlBase: null })?.[0]?.map((b) => b.text)).toEqual([ACK_LABEL]);
    expect(keyboardOf({ ...base, event: 'round_invalid', incidentStatus: null, incidentId: null, ackData: null })).toBeNull();
  });

  // T-326: the buttons of a private chat follow the person's users.locale, like the text above them
  it('the buttons are in the language of the contact: en gives «Take it» / «Open», the web app and iOS words', () => {
    expect(keyboardOf({ ...base, locale: 'en' })).toEqual([
      [
        { text: 'Take it', callback_data: 'A'.repeat(60) },
        { text: 'Open', url: `https://app.dozor.example/incidents/${INCIDENT}` },
      ],
    ]);
    expect(keyboardOf({ ...base, locale: 'en', incidentStatus: 'acknowledged' })?.[0]?.map((b) => b.text)).toEqual(['Open']);
  });

  it('no locale (a chat of the company), ru, or anything but the exact en keeps «Беру» / «Открыть»', () => {
    for (const locale of [undefined, null, '', 'ru', 'EN', 'en ', 'en-US', 'de']) {
      expect(keyboardOf({ ...base, locale })?.[0]?.map((b) => b.text)).toEqual(['Беру', 'Открыть']);
    }
    expect([ACK_LABEL, OPEN_LABEL]).toEqual(['Беру', 'Открыть']);
  });
});

describe('sendMessage body', () => {
  it('goes to the chat and its forum topic, as HTML, without link previews, with the keyboard', () => {
    const keyboard = [[{ text: ACK_LABEL, callback_data: 'x' }]];
    expect(sendMessageBody({ chatId: '-1001234567890', topicId: 42 }, '<b>t</b>', keyboard)).toEqual({
      chat_id: '-1001234567890',
      message_thread_id: 42,
      text: '<b>t</b>',
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: keyboard },
    });
    expect(sendMessageBody({ chatId: '@dozor_alerts', topicId: null }, 't', null)).not.toHaveProperty('message_thread_id');
    expect(sendMessageBody({ chatId: '@dozor_alerts', topicId: null }, 't', null)).not.toHaveProperty('reply_markup');
  });
});

describe('noticeHtml (T-340)', () => {
  it('the subject in bold, every line escaped, no empty line for an empty body, cut to the Telegram limit', () => {
    expect(noticeHtml('A <b> & B', 'x < y\nz > w')).toBe('<b>A &lt;b&gt; &amp; B</b>\nx &lt; y\nz &gt; w');
    expect(noticeHtml('Only', '')).toBe('<b>Only</b>');
    const long = noticeHtml('S', 'é'.repeat(TELEGRAM_MAX_LENGTH * 2));
    expect([...long.replace(/<[^>]+>/g, '')].length).toBeLessThanOrEqual(TELEGRAM_MAX_LENGTH);
  });
});
