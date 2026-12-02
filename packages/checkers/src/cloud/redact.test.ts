import { describe, expect, it } from 'vitest';
import { REDACTED, Redactor, cleanText } from './redact.ts';

const SECRET = 'pa/ss"w&rd<1>+x y';

describe('own secrets', () => {
  const redactor = new Redactor([`Bearer ${SECRET}`]);

  it.each<readonly [string, string]>([
    ['as is', SECRET],
    ['with the scheme', `Bearer ${SECRET}`],
    ['in another case', SECRET.toUpperCase()],
    ['as JSON', JSON.stringify(SECRET).slice(1, -1)],
    ['as JSON with escaped slashes', JSON.stringify(SECRET).slice(1, -1).replaceAll('/', '\\/')],
    ['percent-encoded', encodeURIComponent(SECRET)],
    ['percent-encoded in lower case', encodeURIComponent(SECRET).toLowerCase()],
    ['as a form value', encodeURIComponent(SECRET).replaceAll('%20', '+')],
    ['as HTML', 'pa/ss&quot;w&amp;rd&lt;1&gt;+x y'],
    ['as base64', Buffer.from(SECRET).toString('base64').replace(/=+$/, '')],
    ['as base64url', Buffer.from(SECRET).toString('base64url')],
  ])('%s', (_name, spelling) => {
    for (const text of [redactor.value(`x ${spelling} y`), redactor.preview(`x ${spelling} y`, true, 200)]) {
      expect(text).toContain(REDACTED);
      expect(text.toLowerCase()).not.toContain(spelling.toLowerCase());
    }
  });

  it('Basic: the pair, the password and the base64 text', () => {
    const basic = new Redactor([`Basic ${Buffer.from('robot:hunter22').toString('base64')}`]);
    const text = basic.preview(`a robot:hunter22 b hunter22 c ${Buffer.from('robot:hunter22').toString('base64')}`, true, 500);
    expect(text).not.toMatch(/hunter22|cm9ib3Q/);
  });

  it('cookies: every value', () => {
    expect(new Redactor(['sid=abcdef12; theme=dark']).preview('got abcdef12', true, 100)).toBe(`got ${REDACTED}`);
  });

  it('hides everything when a secret is too short to be found', () => {
    for (const short of ['ab', 'Bearer ab', ' x ', `Basic ${Buffer.from('u:pw').toString('base64')}`]) {
      const redactor2 = new Redactor([short]);
      expect(redactor2.preview('the body', true, 100)).toBe(REDACTED);
      expect(redactor2.value('the body')).toBe(REDACTED);
    }
  });

  it('hides everything when there are too many to look for', () => {
    const cookie = Array.from({ length: 201 }, (_, i) => `a=value${i}`).join(';');
    expect(new Redactor([cookie]).preview('the body', true, 100)).toBe(REDACTED);
  });

  it('a secret at the edge of the preview is not shown in part', () => {
    const token = 'tok_0123456789abcdef';
    const redactor2 = new Redactor([token]);
    for (let at = 0; at <= 60; at += 1) {
      const text = redactor2.preview(`${'.'.repeat(at)}${token}${'.'.repeat(100)}`, true, 40);
      expect(text).not.toContain('tok_0');
    }
  });

  it('a body cut inside a secret does not show its beginning', () => {
    const token = 'tok_0123456789abcdef';
    for (let length = 1; length < token.length; length += 1) {
      expect(new Redactor([token]).preview(`x=${token.slice(0, length)}`, false, 100)).toBe(`x=${REDACTED}`);
    }
    // the same end of a complete body is not a cut secret
    expect(new Redactor([token]).preview('x=tok', true, 100)).toBe('x=tok');
  });

  it('what redaction saves is filled up with the text behind it', () => {
    const token = 'tok_0123456789abcdef'.repeat(3);
    expect(new Redactor([token]).preview(`${token}${'.'.repeat(200)}`, true, 40)).toBe(`${REDACTED}${'.'.repeat(30)}`);
  });

  it('many redactions do not pull the unchecked end of the window into the preview', () => {
    const token = 'tok_0123456789abcdef'.repeat(10);
    for (let pad = 0; pad < token.length; pad += 1) {
      const text = new Redactor([token]).preview(`${'.'.repeat(pad)}${token.repeat(20)}`, true, 300);
      expect(text).not.toContain('tok_');
    }
  });
});

describe('what looks like credentials or personal data', () => {
  const redactor = new Redactor([]);
  it.each([
    ['{"password":"hunter2\\"x","a":1}', '"a":1', 'hunter2'],
    ["{'api_key': 'k-123'}", 'api_key', 'k-123'],
    ['DB_PASSWORD=hunter2&x=1', 'x=1', 'hunter2'],
    ['client_secret: abcdef', 'client_secret', 'abcdef'],
    ['Authorization: Basic cm9ib3Q6eA==', 'Authorization', 'cm9ib3Q6eA'],
    ['see Bearer abcdefgh.1', 'see', 'abcdefgh'],
    ['jwt eyJhbGciOi.eyJzdWIiOi.c2ln end', 'end', 'eyJ'],
    ['postgres://app:hunter2@db/x', 'postgres://', 'hunter2'],
    ['mail ivan.petrov@example.com now', 'now', 'ivan'],
    ['a -----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY----- b', ' b', 'MIIE'],
    ['a -----BEGIN RSA PRIVATE KEY-----\nMIIE', 'a ', 'MIIE'],
    ['{"token":"cut in the mid', 'token', 'cut in'],
  ])('%j', (text, kept, hidden) => {
    const preview = redactor.preview(text, true, 500);
    expect(preview).toContain(kept);
    expect(preview).not.toContain(hidden);
  });

  it('leaves an ordinary health answer alone', () => {
    const body = '{\n  "status": "ok",\n  "version": "1.4.2",\n  "uptime": 7214\n}';
    expect(redactor.preview(body, true, 500)).toBe(body);
  });

});

// Work is counted instead of timed: the same text twice as long may cost about twice as much, not four times.
describe('the cost has a bound', () => {
  const steps = (run: () => void): number => {
    let count = 0;
    const get = Object.getOwnPropertyDescriptor(Map.prototype, 'get')?.value as (this: Map<unknown, unknown>, key: unknown) => unknown;
    Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown): unknown {
      count += 1;
      return get.call(this, key);
    };
    try {
      run();
    } finally {
      Map.prototype.get = get;
    }
    return count;
  };

  it('of the search: hostile secrets and text are linear', () => {
    // every position of the text is the beginning of the secret, which only differs at its end
    const secret = `${'a'.repeat(3000)}b`;
    const redactor = new Redactor([secret]);
    const one = steps(() => void redactor.preview('a'.repeat(20_000), true, 16_384));
    const two = steps(() => void redactor.preview('a'.repeat(40_000), true, 16_384));
    expect(one).toBeGreaterThan(0);
    expect(one).toBeLessThan(20_000 * 8);
    expect(two).toBeLessThan(one * 3);
  });

  it('of a body: only as much is looked at as the preview can need', () => {
    const redactor = new Redactor(['tok_0123456789abcdef']);
    const small = steps(() => void redactor.preview('a'.repeat(100_000), true, 1000));
    const large = steps(() => void redactor.preview('a'.repeat(10_000_000), true, 1000));
    expect(large).toBe(small);
    expect(steps(() => void redactor.value('a'.repeat(10_000_000)))).toBeLessThan(5000 * 8);
  });

  it('of the cleaning: no step reads the whole body', () => {
    let longest = 0;
    const replace = Object.getOwnPropertyDescriptor(String.prototype, 'replace')?.value as (this: string, ...args: unknown[]) => string;
    String.prototype.replace = function (this: string, ...args: unknown[]): string {
      longest = Math.max(longest, this.length);
      return replace.apply(this, args);
    };
    try {
      new Redactor(['tok_0123456789abcdef']).preview('a'.repeat(1_000_000), true, 1000);
    } finally {
      String.prototype.replace = replace;
    }
    expect(longest).toBeGreaterThan(1000);
    expect(longest).toBeLessThan(20_000);
  });

  it('of the secrets: too much to search for hides everything', () => {
    expect(new Redactor(['x'.repeat(4000)]).preview('the body', true, 100)).toBe('the body');
    expect(new Redactor(Array.from({ length: 50 }, (_, i) => `${i}${'x'.repeat(4000)}`)).preview('the body', true, 100)).toBe(REDACTED);
  });

  it.each([
    ['quotes', 'pwd="'], ['backslashes', 'pwd="\\\n'], ['keys', 'password'], ['tokens', '-eyJ'], ['letters', 'a'], ['dots', 'a@a.'], ['urls', '://'], ['pem', '-----BEGIN A-----'],
    ['entities', '&#x74;'], ['half entities', '&#'], ['escapes', '\\u0074'], ['percent', '%74'], ['double', '&amp;#x74;'],
  ])('hostile text ends: %s', (_name, unit) => {
    const text = unit.repeat(Math.ceil(300_000 / unit.length));
    const preview = new Redactor(['tok_0123456789abcdef']).preview(text, false, 16_384);
    expect(preview.length).toBeLessThanOrEqual(16_384);
  });
});

describe('spellings of single characters', () => {
  const SECRET = 'Tok/0123<a&b>é';
  const redactor = new Redactor([`Bearer ${SECRET}`]);
  const each = (encode: (code: number, char: string) => string): string => [...SECRET].map((char) => encode(char.codePointAt(0) ?? 0, char)).join('');
  const hex = (code: number, length: number): string => code.toString(16).padStart(length, '0');
  const escaped = each((code) => `&#${code};`);

  it.each<readonly [string, string]>([
    ['HTML decimal', escaped],
    ['HTML decimal with zeros', each((code) => `&#000${code};`)],
    ['HTML hex', each((code) => `&#x${hex(code, 2)};`)],
    ['HTML hex in upper case with zeros', each((code) => `&#X00${hex(code, 2).toUpperCase()};`)],
    ['HTML named', SECRET.replace('/', '&sol;').replace('<', '&lt;').replace('&b', '&amp;b').replace('>', '&gt;')],
    ['HTML named without a semicolon', 'Tok/0123&lt;a&amp;b&gt;é'],
    ['JSON, every character', each((code) => `\\u${hex(code, 4)}`)],
    ['JSON in upper case', each((code) => `\\u${hex(code, 4).toUpperCase()}`)],
    ['JSON style of <, > and &', SECRET.replace('<', '\\u003c').replace('&', '\\u0026').replace('>', '\\u003e')],
    ['JSON with an escaped slash', SECRET.replace('/', '\\/')],
    ['JavaScript \\x', each((code, char) => (code < 256 ? `\\x${hex(code, 2)}` : char))],
    ['JavaScript \\u{}', each((code) => `\\u{${hex(code, 2)}}`)],
    ['percent, every byte', [...Buffer.from(SECRET)].map((byte) => `%${hex(byte, 2)}`).join('')],
    ['mixed', each((code, char) => [char, `&#${code};`, `\\u${hex(code, 4)}`][code % 3] ?? char)],
    ['escaped twice: HTML in HTML', escaped.replaceAll('&', '&amp;')],
    ['escaped twice: JSON in HTML', each((code) => `&#92;u${hex(code, 4)}`)],
    ['escaped twice: percent in percent', encodeURIComponent(encodeURIComponent(SECRET))],
    ['hex', Buffer.from(SECRET).toString('hex')],
    ['hex of latin-1', Buffer.from(SECRET, 'latin1').toString('hex')],
    ['base64 of latin-1', Buffer.from(SECRET, 'latin1').toString('base64').replace(/=+$/, '')],
    ['latin-1 bytes read as UTF-8', Buffer.from(SECRET, 'latin1').toString('utf8')],
    ['UTF-8 bytes read as latin-1', Buffer.from(SECRET, 'utf8').toString('latin1')],
    ['zero width characters inside', [...SECRET].join(String.fromCodePoint(0x200b))],
    ['soft hyphens and direction marks inside', [...SECRET].join(String.fromCodePoint(0xad, 0x202e))],
    ['zero width characters as entities', [...SECRET].join('&#8203;')],
    ['NUL inside', [...SECRET].join(String.fromCodePoint(0))],
    ['UTF-16LE read as UTF-8', Buffer.from(SECRET.replace('é', ''), 'utf16le').toString('utf8')],
  ])('%s', (name, spelling) => {
    const own = name === 'UTF-16LE read as UTF-8' ? new Redactor([SECRET.replace('é', '')]) : redactor;
    const text = `(before) ${spelling} (after)`;
    // the last base64 character also encodes what follows the secret, so it is not searched: it carries at most 6 bits of it
    const expected = name.startsWith('base64') ? `(before) ${REDACTED}${spelling.slice(-1)} (after)` : `(before) ${REDACTED} (after)`;
    expect(own.preview(text, true, 4000)).toBe(expected);
    expect(own.value(text)).toBe(expected);
  });

  it('an escape cut in the middle does not show the beginning of the secret', () => {
    const token = new Redactor(['tok_0123456789abcdef']);
    const whole = [...'tok_0123456789abcdef'].map((c) => `&#${c.charCodeAt(0)};`).join('');
    for (let cut = 1; cut < whole.length; cut += 1) {
      const preview = token.preview(`x=${whole.slice(0, cut)}`, false, 1000);
      const shown = preview.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
      // not one character of the secret: it is redacted, or cut off together with the broken escape
      expect(['x=', `x=${REDACTED}`]).toContain(shown);
    }
  });

  it('a body in UTF-16 with the secret at the cut is not shown in part', () => {
    const token = new Redactor(['tok_0123456789abcdef']);
    for (let pad = 0; pad < 60; pad += 1) {
      const text = Buffer.from(`${'.'.repeat(pad)}tok_0123456789abcdef${'.'.repeat(60)}`, 'utf16le').toString('utf8');
      expect(token.preview(text, true, 50)).not.toContain('tok_');
    }
  });

  it('leaves other escapes as they are', () => {
    expect(redactor.preview('a &lt;b&gt; \\u0041 %41 &#65; &unknown; \\n', true, 100)).toBe('a &lt;b&gt; \\u0041 %41 &#65; &unknown; \\n');
  });

  it('a secret inside the beginning of a longer one is found', () => {
    expect(new Redactor(['abcdefgh', 'cdef']).preview('abcdefx', true, 100)).toBe(`ab${REDACTED}x`);
  });

  it('overlapping secrets are one redaction', () => {
    expect(new Redactor(['abcdef', 'cdefgh', 'cdef']).preview('x abcdefgh y', true, 100)).toBe(`x ${REDACTED} y`);
  });
});

describe('secrets that look like escapes themselves', () => {
  it.each<readonly [string, string, string]>([
    ['percent inside, JSON slash escape around', 'abc%41def/ghij', JSON.stringify('abc%41def/ghij').replaceAll('/', '\\/')],
    ['entity inside, JSON quote escape around', 'abc&lt;def"ghij', JSON.stringify('abc&lt;def"ghij')],
    ['backslash escape inside, HTML around', 'ab\\u0041cd<ef', 'ab\\u0041cd&lt;ef'],
    ['percent inside, percent-encoded around', 'k%2Fv=1&x', encodeURIComponent('k%2Fv=1&x')],
  ])('%s', (_name, secret, echoed) => {
    const redactor = new Redactor([secret]);
    const preview = redactor.preview(`(before) ${echoed} (after)`, true, 1000);
    // the quotes of JSON around the secret are not part of it
    expect(preview.replaceAll('"', '')).toBe(`(before) ${REDACTED} (after)`);
  });
});

describe('what is the secret of a header value', () => {
  it('a first word that is not a known scheme is part of the secret', () => {
    const redactor = new Redactor(['firstpart second-part-9']);
    expect(redactor.preview('x firstpart second-part-9 y', true, 100)).toBe(`x ${REDACTED} y`);
    // the words are not secrets on their own: a text that happens to contain one is left alone
    expect(redactor.preview('x firstpart y', true, 100)).toBe('x firstpart y');
  });

  it.each(['Bearer', 'bearer', 'Token', 'Digest', 'ApiKey', 'DPoP'])('behind the scheme %s the rest is a secret on its own', (scheme) => {
    expect(new Redactor([`${scheme} abcdefgh`]).preview('x abcdefgh y', true, 100)).toBe(`x ${REDACTED} y`);
  });

  it('the whole value with a known scheme is found too', () => {
    expect(new Redactor(['Bearer abcdefgh']).preview('x Bearer abcdefgh y', true, 100)).toBe(`x ${REDACTED} y`);
  });
});

describe('base64 in longer texts', () => {
  const SECRET = 'correct horse battery staple 42';
  const redactor = new Redactor([SECRET]);

  it.each(['', 'a', 'ab', 'abc', 'abcd'])('inside a longer base64 text, after %j', (before) => {
    const text = Buffer.from(`${before}${SECRET}and more`).toString('base64');
    expect(redactor.preview(text, true, 1000)).toContain(REDACTED);
    expect(redactor.preview(text, true, 1000)).not.toMatch(/Y29ycmVjdC|NvcnJlY3|jb3JyZWN0/);
  });

  it.each([['MIME, 76 characters', 76, '\r\n'], ['PEM, 64 characters', 64, '\n'], ['inside JSON', 16, '\\n']] as const)(
    'wrapped: %s',
    (_name, width, lineBreak) => {
      const base64 = Buffer.from(`${SECRET}${SECRET}${SECRET}`).toString('base64');
      const wrapped = (base64.match(new RegExp(`.{1,${width}}`, 'g')) ?? []).join(lineBreak);
      const preview = redactor.preview(`data: ${wrapped} end`, true, 1000);
      expect(preview).toContain(REDACTED);
      expect(preview).not.toMatch(/Y29ycmVjdC|hvcnNl|YmF0dGVyeS/);
      expect(preview.endsWith(' end')).toBe(true);
    },
  );
});

describe('cleanText', () => {
  it('drops control and direction characters and broken pairs, keeps lines', () => {
    const rlo = String.fromCodePoint(0x202e);
    const separator = String.fromCodePoint(0x2028);
    expect(cleanText(`a\u0000b\x1b[31m\n\tc${rlo}d${separator}e\ud800f`, 100)).toBe('ab[31m\n\tcdef');
    expect(cleanText('ab😀', 3)).toBe('ab');
    expect(cleanText('abcdef', 3)).toBe('abc');
  });

  it('a preview of zero characters is empty', () => {
    expect(new Redactor([]).preview('abc', true, 0)).toBe('');
  });
});
