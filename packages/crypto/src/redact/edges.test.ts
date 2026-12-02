// Edges found by mutation testing of the third round: each case pins one decision of decode, text, keys, deep, structure and named.
import { describe, expect, it } from 'vitest';
import { createRedactor, redact, redactText } from './index.ts';

const S = 'Zq7xVwKfT';

describe('decoding', () => {
  it('entities, the end of the text and three levels of encoding', () => {
    expect(redactText(`password&equals;${S} tail`)).toBe('password&equals;[redacted] tail');
    // The secret stands at the very end of an encoded text: the hidden part must reach the last character.
    expect(redactText(`pass%77ord=${S}`)).toBe('pass%77ord=[redacted]');
    expect(redactText(`pass%252577ord=${S} tail`)).toBe('pass%252577ord=[redacted] tail');
  });
});

it('a hidden part inside a twice encoded run is mapped to the original', () => {
  const value = encodeURIComponent('пар').replaceAll('%', '%25');
  expect(redactText(`pass%252577ord=${value} tail`)).toBe('pass%252577ord=[redacted] tail');
});

it('an object without names: a bracket inside a single-quoted string does not open a structure', () => {
  expect(redactText(`[ { value: '${S}', note: 'a{b', name: 'token' } ]`).includes(S)).toBe(false);
  expect(redactText(`[{"name":"password"},{"value":"${S}"}]`).includes(S)).toBe(false);
});

describe('text', () => {
  it('overlapping findings give one marker', () => {
    expect(redactText(`password=Bearer abcdefgh tail`)).toBe('password=[redacted] tail');
    expect(redactText(`Authorization: Bearer abcdefgh tail`)).toBe('Authorization: [redacted]');
  });
});

describe('names', () => {
  it('the last segment of a dotted name counts', () => {
    expect(redactText(`{"headers.0.name":"X-Api-Key","headers.0.value":"${S}"}`).includes(S)).toBe(false);
    expect(JSON.stringify(redact({ 'h.name': 'password', 'h.value': S })).includes(S)).toBe(false);
  });

  it('a value-first code outside of brackets, after a plain pair', () => {
    expect(redactText('value=h-1 name=host value=004217 name=code')).toBe('value=h-1 name=host value=[redacted] name=code');
    // Name first: the code name after a value belongs to the next value.
    expect(redactText('name=host value=db-1 name=code value=not_found')).toBe('name=host value=db-1 name=code value=not_found');
  });

  it('a command given with .exe', () => {
    expect(redact(['C:\\tools\\mysql.exe', `-p${S}`])).toEqual(['C:\\tools\\mysql.exe', '[redacted]']);
  });

  it('a path of a URL is not the name of a field', () => {
    const value = { path: '/api/v1/secrets', data: { id: 1 }, value: 'ok' };
    expect(redact(value)).toEqual(value);
    expect(redactText(JSON.stringify(value))).toBe(JSON.stringify(value));
  });

  it('a path list names the field by its last part only', () => {
    const issue = '{"path":["checks",0,"interval_s"],"input":5,"message":"password too short"}';
    expect(redactText(issue)).toBe(issue);
    expect(redactText(`{"path":["user","email"],"input":"${S}"}`).includes(S)).toBe(false);
  });
});

describe('the reserve of errors', () => {
  it('error texts paid from the reserve are shorter, so that the third error keeps its message', () => {
    const before = Array.from({ length: 4 }, () => 'word '.repeat(1_700));
    const errors = Array.from({ length: 3 }, (_, i) => {
      const error = new Error(`${i === 2 ? 'the third' : 'm'} ${'x '.repeat(5_000)}`);
      error.stack = 's\n'.repeat(5_000);
      return error;
    });
    const out = JSON.stringify(redact({ before, errors }));
    expect(out).toContain('the third');
  });

  it('a private key check that cannot be paid hides the string', () => {
    const pems = Array.from({ length: 400 }, () => `-----BEGIN PRIVATE KEY-----${'A'.repeat(30_000)}`);
    const out = createRedactor({ maxEntries: 1000, maxNodes: 100_000 })(pems);
    expect(Array.isArray(out) && out.at(-1)).toBe('[redacted]');
  });
});

describe('brackets', () => {
  it('an apostrophe of prose does not open a string', () => {
    const text = `{"a":"x"} it's here {"name":"host","value":"h-1"} {"name":"token","value":"${S}"}`;
    expect(redactText(text)).toBe(`{"a":"x"} it's here {"name":"host","value":"h-1"} {"name":"token","value":"[redacted]"}`);
  });

  it('a single-quoted string with a bracket inside is a string', () => {
    const text = `[ { name: 'host', value: 'a}b' }, { name: 'region', value: 'fra' }, { name: 'token', value: '${S}' } ]`;
    expect(redactText(text)).toBe(`[ { name: 'host', value: 'a}b' }, { name: 'region', value: 'fra' }, { name: 'token', value: '[redacted]' } ]`);
  });

  it('a quote of prose ends at the line end', () => {
    const text = `he said "hi\n{"name":"host","value":"h-1"}\n{"name":"token","value":"${S}"}`;
    expect(redactText(text)).toBe(`he said "hi\n{"name":"host","value":"h-1"}\n{"name":"token","value":"[redacted]"}`);
  });

  it('an escaped quote does not end a string', () => {
    const text = `[{"name":"host","value":"a\\"}b"},{"name":"region","value":"fra"},{"name":"token","value":"${S}"}]`;
    expect(redactText(text)).toBe(`[{"name":"host","value":"a\\"}b"},{"name":"region","value":"fra"},{"name":"token","value":"[redacted]"}]`);
  });

  it('a closing bracket of the other kind closes nothing', () => {
    const text = `{"list":[1,2}, "name":"host","value":"h-1"} {"name":"token","value":"${S}"}`;
    expect(redactText(text).includes('"value":"h-1"')).toBe(true);
    expect(redactText(text).includes(S)).toBe(false);
  });
});

describe('outside of brackets', () => {
  it('names after a long value are counted from its end', () => {
    expect(redactText(`value="${'x'.repeat(600)} ${S}" key=region name=password`).includes(S)).toBe(false);
  });
});

describe('query configs', () => {
  it('a comment in front of a statement without placeholders', () => {
    expect(JSON.stringify(redact({ text: "/* c */ insert into t values ('x')", values: [S] })).includes(S)).toBe(false);
    expect(JSON.stringify(redact({ text: "-- c\nupdate t set a = 'x'", values: [S] })).includes(S)).toBe(false);
  });
});
