import { describe, expect, it } from 'vitest';
import { testMessage } from '../testing/config.ts';
import { MailerError } from './errors.ts';
import { CORE_SUBJECTS } from '../testing/core-subjects.ts';
import { checkMessage, checkSubject, encodeSubject, MAX_SUBJECT_CODE_POINTS } from './message.ts';

const LIMIT = 10_000;

function refusedField(overrides: Record<string, unknown>): string | undefined {
  try {
    checkMessage(testMessage(overrides), LIMIT);
  } catch (error) {
    if (error instanceof MailerError) return error.field;
    throw error;
  }
  return undefined;
}

describe('checkSubject', () => {
  it.each([
    'Check failed',
    'Проверка «API» не пройдена',
    'Сбой 🔥 on prod',
    'with: colon, and "quotes" and (parens) =? alone',
    'a'.repeat(MAX_SUBJECT_CODE_POINTS),
    '🔥'.repeat(MAX_SUBJECT_CODE_POINTS),
  ])('accepts %#', (subject) => expect(checkSubject(subject)).toBeNull());

  const refused: Array<[string, unknown, string]> = [
    ['LF', 'a\nBcc: x@example.test', 'control_character'],
    ['CR', 'a\rBcc: x@example.test', 'control_character'],
    ['CRLF', 'a\r\nBcc: x@example.test', 'control_character'],
    ['NUL', 'a\u0000b', 'control_character'],
    ['tab', 'a\tb', 'control_character'],
    ['ESC', 'a\u001bb', 'control_character'],
    ['DEL', 'a\u007fb', 'control_character'],
    ['C1 NEL', 'a\u0085b', 'control_character'],
    ['line separator', 'a\u2028b', 'control_character'],
    ['paragraph separator', 'a\u2029b', 'control_character'],
    ['RLO', 'a\u202eb', 'bidi_character'],
    ['LRE', 'a\u202ab', 'bidi_character'],
    ['LRM', 'a\u200eb', 'bidi_character'],
    ['RLI', 'a\u2067b', 'bidi_character'],
    ['PDI', 'a\u2069b', 'bidi_character'],
    ['ALM', 'a\u061cb', 'bidi_character'],
    ['lone high surrogate', 'a\ud800b', 'malformed_text'],
    ['lone low surrogate', 'a\udc00b', 'malformed_text'],
    ['spaces only', '   ', 'padded'],
    ['leading space', ' a', 'padded'],
    ['trailing space', 'a ', 'padded'],
    ['over the limit', 'a'.repeat(MAX_SUBJECT_CODE_POINTS + 1), 'too_long'],
    ['over the limit in code points', '🔥'.repeat(MAX_SUBJECT_CODE_POINTS + 1), 'too_long'],
    ['not a string', 5, 'not_a_string'],
    ['undefined', undefined, 'not_a_string'],
    ['array', ['a'], 'not_a_string'],
  ];
  it.each(refused)('refuses %s (not cleaned)', (_name, subject, reason) => expect(checkSubject(subject)).toBe(reason));
});

describe('subjects made by the rules of core', () => {
  it.each(CORE_SUBJECTS.map(([, subject], i) => [i, subject] as const))('number %i is never refused', (_i, subject) => {
    expect(checkSubject(subject)).toBeNull();
  });

  it('every single character that core leaves in a subject passes, every one it removes is refused', () => {
    // The rule of core (packages/core/src/notify/email.ts and sanitize.ts) over all code points, with letters around it.
    const removed = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}\p{Bidi_Control}]/u;
    const wrong: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      const subject = `a${String.fromCodePoint(cp)}b`;
      if ((checkSubject(subject) === null) === removed.test(subject)) wrong.push(cp.toString(16));
    }
    expect(wrong).toEqual([]);
  }, 60_000);
});

describe('encodeSubject', () => {
  it('leaves short printable ASCII alone, up to exactly 60 characters', () => {
    expect(encodeSubject('Check "api" failed: 500 (x) =1')).toBe('Check "api" failed: 500 (x) =1');
    expect(encodeSubject('a'.repeat(60))).toBe('a'.repeat(60));
    expect(encodeSubject('a'.repeat(61))).not.toContain('aaaa');
    expect(encodeSubject('')).toBe('');
  });

  it('encodes as a whole whatever could be read as an encoded word', () => {
    for (const subject of ['=?', 'a =?utf-8?q?x?= b', '=?x?y?z?=']) expect(encodeSubject(subject)).toBe(`=?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`);
  });

  it('cuts between characters, never inside one, at every alignment', () => {
    for (let pad = 0; pad < 45; pad++) {
      const subject = 'a'.repeat(pad) + '\u{1f525}'.repeat(20) + 'ж'.repeat(40) + '€'.repeat(40);
      const words = encodeSubject(subject).split('\r\n ');
      const parts = words.map((w) => Buffer.from(/^=\?UTF-8\?B\?([^?]+)\?=$/.exec(w)?.[1] ?? '', 'base64'));
      for (const word of words) expect(word.length).toBeLessThanOrEqual(64);
      expect(parts.map((p) => new TextDecoder('utf-8', { fatal: true }).decode(p)).join('')).toBe(subject);
    }
  });
});

describe('checkMessage', () => {
  it('returns the checked message with the html left undefined when it is not given', () => {
    const { html, ...rest } = testMessage();
    void html;
    const checked = checkMessage(rest, LIMIT);
    expect(checked.html).toBeUndefined();
    expect(checked.to).toBe('user@example.test');
  });

  it.each([
    ['to', { to: 'a@example.test, b@example.test' }],
    ['to', { to: 'Name <a@example.test>' }],
    ['to', { to: ['a@example.test'] }],
    ['to', { to: undefined }],
    ['subject', { subject: 'a\r\nBcc: x@example.test' }],
    ['subject', { subject: undefined }],
    ['kind', { kind: 'marketing' }],
    ['kind', { kind: undefined }],
    ['messageId', { messageId: 'no-brackets@dozor.example.test' }],
    ['messageId', { messageId: '<a@b>\r\nBcc: x@example.test' }],
    ['messageId', { messageId: '<a b@dozor.example.test>' }],
    ['messageId', { messageId: '<>' }],
    ['messageId', { messageId: `<${'a'.repeat(129)}@dozor.example.test>` }],
    ['messageId', { messageId: undefined }],
    ['text', { text: '' }],
    ['text', { text: undefined }],
    ['text', { text: { path: 'C:/secret.txt' } }],
    ['text', { text: { href: 'http://127.0.0.1/x' } }],
    ['text', { text: 'a\u0000b' }],
    ['text', { text: 'a\ud800b' }],
    ['text', { text: 'x'.repeat(LIMIT + 1) }],
    ['html', { html: { path: 'C:/secret.html' } }],
    ['html', { html: { href: 'http://127.0.0.1/x' } }],
    ['html', { html: '' }],
    ['html', { html: 'a\u0000b' }],
    ['html', { html: 'x'.repeat(LIMIT + 1) }],
  ])('refuses a bad %s', (field, overrides) => expect(refusedField(overrides)).toBe(field));

  it('measures the body limit in UTF-8 bytes, exactly at the limit passes', () => {
    expect(refusedField({ text: 'x'.repeat(LIMIT) })).toBeUndefined();
    expect(refusedField({ text: 'ж'.repeat(LIMIT / 2) })).toBeUndefined();
    expect(refusedField({ text: 'ж'.repeat(LIMIT / 2 + 1) })).toBe('text');
  });

  it('refuses a message that is not an object', () => {
    for (const value of [null, undefined, 'x', 5]) expect(() => checkMessage(value, LIMIT)).toThrow(MailerError);
  });

  it('refuses a message whose getter throws, without leaking the thrown text', () => {
    const hostile = {
      ...testMessage(),
      get subject(): string {
        throw new Error('secret-detail user@example.test');
      },
    };
    try {
      checkMessage(hostile, LIMIT);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MailerError);
      expect(String(error)).not.toContain('secret-detail');
    }
  });

  it('error carries the field name, never the value', () => {
    try {
      checkMessage(testMessage({ to: 'leak-me@bad,example.test' }), LIMIT);
      expect.unreachable();
    } catch (error) {
      const text = JSON.stringify(error) + String(error) + (error instanceof Error ? (error.stack ?? '') : '');
      expect(text).not.toContain('leak-me');
      expect(error).toMatchObject({ code: 'invalid_message', outcome: 'permanent', field: 'to' });
    }
  });
});
