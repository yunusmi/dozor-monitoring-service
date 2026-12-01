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
    for (const text of [redactor.secrets(`x ${spelling} y`), redactor.preview(`x ${spelling} y`, true, 200)]) {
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
      expect(redactor2.secrets('the body')).toBe(REDACTED);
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
      expect(new Redactor([token]).preview(`x=${token.slice(0, length)}`, false, 100)).toBe('x=');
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

  it.each([
    ['quotes', 'pwd="'.repeat(8000)],
    ['backslashes', `pwd="${'\\\n'.repeat(20_000)}`],
    ['keys', 'password'.repeat(5000)],
    ['tokens', '-eyJ'.repeat(10_000)],
    ['mails', 'a'.repeat(40_000)],
    ['dots', `a@${'a.'.repeat(20_000)}`],
    ['urls', '://'.repeat(13_000)],
    ['pem', '-----BEGIN A-----'.repeat(2000)],
  ])('hostile text takes linear time: %s', (_name, text) => {
    const startedAt = performance.now();
    redactor.preview(text, false, 16_384);
    expect(performance.now() - startedAt).toBeLessThan(1500);
  });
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
