import { describe, expect, it } from 'vitest';
import { isHostname, isPlainAddress } from './address.ts';

describe('isPlainAddress', () => {
  it.each(['user@example.test', 'first.last+tag@mail.example.test', 'a@b.co', 'x_y@sub.domain.example.test', 'user@xn--80ak6aa92e.xn--p1ai'])(
    'accepts %s',
    (value) => expect(isPlainAddress(value)).toBe(true),
  );

  const refused: Array<[string, string]> = [
    ['empty', ''],
    ['no at', 'user.example.test'],
    ['two at', 'a@b@example.test'],
    ['several recipients with comma', 'a@example.test,b@example.test'],
    ['several recipients with semicolon', 'a@example.test;b@example.test'],
    ['several recipients with space', 'a@example.test b@example.test'],
    ['display name', 'Name <a@example.test>'],
    ['angle brackets', '<a@example.test>'],
    ['comment', 'a(comment)@example.test'],
    ['comment after', 'a@example.test (comment)'],
    ['group', 'group: a@example.test;'],
    ['quoted local part', '"a b"@example.test'],
    ['quoted with crlf', '"a\r\nBcc: x@example.test"@example.test'],
    ['LF injection', 'a@example.test\nBcc: x@example.test'],
    ['CR injection', 'a@example.test\rBcc: x@example.test'],
    ['CRLF in the local part', 'a\r\nb@example.test'],
    ['NUL', 'a\u0000@example.test'],
    ['tab', 'a\t@example.test'],
    ['DEL', 'a\u007f@example.test'],
    ['C1 control', 'a\u0085@example.test'],
    ['line separator', 'a @example.test'],
    ['bidi override', 'a‮@example.test'],
    ['bidi isolate in the domain', 'a@exam⁦ple.test'],
    ['zero width space', 'a​@example.test'],
    ['encoded word', '=?utf-8?q?a?=@example.test'],
    ['encoded word with base64', '=?utf-8?b?YQ==?=@example.test'],
    ['unicode domain (IDN)', 'a@пример.тест'],
    ['unicode local part', 'юзер@example.test'],
    ['fullwidth lookalike at', 'a＠example.test'],
    ['percent route', 'a%b.example.test@relay.example.test'],
    ['bang route', 'a!b@example.test'],
    ['pipe', 'a|b@example.test'],
    ['leading dash (option injection)', '-oProxy@example.test'],
    ['leading dot', '.a@example.test'],
    ['trailing dot in the local part', 'a.@example.test'],
    ['double dot', 'a..b@example.test'],
    ['IP literal', 'a@[127.0.0.1]'],
    ['bare IP', 'a@127.0.0.1'],
    ['single label domain', 'a@localhost'],
    ['trailing dot domain', 'a@example.test.'],
    ['empty label', 'a@example..test'],
    ['label starting with dash', 'a@-example.test'],
    ['numeric tld', 'a@example.123'],
    ['local part over 64', `${'a'.repeat(65)}@example.test`],
    ['label over 63', `a@${'b'.repeat(64)}.test`],
    ['over 254 characters', `a@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.${'e'.repeat(63)}.test`],
    ['leading space', ' a@example.test'],
    ['trailing space', 'a@example.test '],
    ['trailing newline', 'a@example.test\n'],
  ];
  it.each(refused)('refuses %s', (_name, value) => expect(isPlainAddress(value)).toBe(false));

  it('refuses what is not a string', () => {
    for (const value of [undefined, null, 1, {}, ['a@example.test'], { toString: () => 'a@example.test' }]) expect(isPlainAddress(value)).toBe(false);
  });

  it('accepts exactly 64 characters of local part, refuses 65; exactly 254 in total, refuses 255', () => {
    expect(isPlainAddress(`${'a'.repeat(64)}@example.test`)).toBe(true);
    expect(isPlainAddress(`${'a'.repeat(65)}@example.test`)).toBe(false);
    const labels = [`${'b'.repeat(63)}`, `${'c'.repeat(63)}`, `${'d'.repeat(58)}`, 'te'];
    const at254 = `${'a'.repeat(64)}@${labels.join('.')}`;
    expect(at254.length).toBe(254);
    expect(isPlainAddress(at254)).toBe(true);
    const at255 = `${'a'.repeat(64)}@${[labels[0], labels[1], 'd'.repeat(59), 'te'].join('.')}`;
    expect(at255.length).toBe(255);
    expect(isPlainAddress(at255)).toBe(false);
  });
});

describe('isHostname', () => {
  it('accepts letters, digits and inner hyphens', () => {
    expect(isHostname('mail.example.test')).toBe(true);
    expect(isHostname('a-b.example.test')).toBe(true);
  });
  it('refuses everything else', () => {
    for (const value of ['', 'a b', 'a_b.test', '-a.test', 'a-.test', 'a..test', 'a.test.', 'a\n.test', 'пример.тест', 'x'.repeat(254)]) {
      expect(isHostname(value)).toBe(false);
    }
  });
});
