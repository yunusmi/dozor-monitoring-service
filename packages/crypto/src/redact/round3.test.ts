// Findings of the third review round and the open follow-ups of the second: each case failed on 810b196.
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createRedactor, redact, redactText } from './index.ts';
import { MAX_STEPS, RESERVE_STEPS } from './deep.ts';
import { redactTextMetered } from './text.ts';

const S = 'Zq7xVwKfT';
const far = 'x'.repeat(700);

function shows(value: unknown): boolean {
  return JSON.stringify(redact(value)).includes(S) || inspect(redact(value), { depth: 20 }).includes(S);
}

describe('X1: a value before its name', () => {
  it.each([
    `{"value":"${S}","text":"note","name":"email"}`,
    `{"value":"${S}","content":"note","data":"x","name":"email"}`,
    `{"value":"${S}","content":null,"key":"password"}`,
    `{"value":"${S}","y":"${far}","name":"password"}`,
    `{"data":"{\\"name\\":\\"a\\",\\"x\\":\\"${far}\\"}","name":"email","value":"${S}"}`,
    `{"data":"{\\"name\\":\\"a\\",\\"x\\":\\"${far}\\",\\"v\\":\\"${S}\\"}","name":"email"}`,
    // The case of the review: a quoted container longer than 500 characters, before its own name.
    `{"data":"{\\"name\\":\\"a\\",\\"x\\":\\"${far} ${S}\\"}","name":"email"}`,
    `[{"value":"h-1","name":"host"},{"value":"${S}","name":"token"}]`,
    `value=${S} text=note name=password`,
    `value: ${S}\ntext: note\nname: password`,
    `{ value: '${S}', text: 'note', name: 'email' }`,
  ])('case %#', (text) => {
    expect(redactText(text).includes(S)).toBe(false);
  });

  it('two values of one name, in both orders', () => {
    for (const text of [`{"name":"token","value":"${S}","text":"${S}"}`, `{"value":"${S}","text":"${S}","name":"token"}`]) {
      expect(redactText(text).includes(S)).toBe(false);
    }
  });

  it('a value-first code after a plain pair', () => {
    expect(redactText('[{"value":"h-1","name":"host"},{"value":"ABCD-1234","name":"code"}]')).toBe(
      '[{"value":"h-1","name":"host"},{"value":"[redacted]","name":"code"}]',
    );
  });

  it('XML elements and PHP dumps', () => {
    for (const text of [
      `<item><name>email</name><value>${S}</value></item>`,
      `<item><value>${S}</value><name>email</name></item>`,
      `<ns:header><ns:name>X-Api-Key</ns:name><ns:value>${S}</ns:value></ns:header>`,
      `array(2) {\n  ["name"]=>\n  string(5) "token"\n  ["value"]=>\n  string(9) "${S}"\n}`,
      `array(2) { ["value"]=> string(9) "${S}" ["name"]=> string(5) "token" }`,
    ]) {
      expect(redactText(text).includes(S)).toBe(false);
    }
    expect(redactText('<item><name>host</name><value>db-1</value></item>')).toBe('<item><name>host</name><value>db-1</value></item>');
  });

  it('a structure only hides itself: the rest of the record stays', () => {
    const text = 'request data: {"a":1} answer 422 {"error":{"code":"invalid","message":"bad","field":"email"},"status":422}';
    expect(redactText(text)).toBe(text);
  });
});

describe('X2: SequelizeOptimisticLockError', () => {
  it('the values of the row are hidden, their names stay', () => {
    const error = Object.assign(new Error('Attempting to update a stale model instance: User'), {
      name: 'SequelizeOptimisticLockError', modelName: 'User', values: { login: S, version: 3 }, where: { id: 1, version: 2 },
    });
    expect(shows(error)).toBe(false);
    expect(redact(error)).toMatchObject({ modelName: 'User', values: { login: '[redacted]', version: '[redacted]' } });
    expect(shows({ name: 'SequelizeOptimisticLockError', modelName: 'User', values: [S], where: S })).toBe(false);
  });
});

describe('stripped copies of errors', () => {
  it.each<[string, unknown]>([
    ['SQLSTATE and a Russian detail', { code: '23505', detail: `Ключ "(login)=(${S})" уже существует.` }],
    ['SQLSTATE and where', { code: '22P02', where: `COPY t, line 1: "${S}"` }],
    ['SQLSTATE and detail as a cause', new Error('x', { cause: { code: '23505', detail: S } })],
    ['type and origin of Sequelize', { message: 'login must be unique', type: 'unique violation', path: 'login', value: S, origin: 'DB' }],
    ['type and origin, other spelling', { message: 'x', type: 'Validation error', path: 'login', value: S, origin: 'FUNCTION' }],
    ['record and errors', { record: { login: S }, errors: [] }],
    ['detail under original', { original: { detail: S } }],
    ['Zod path and input', { code: 'invalid_type', path: ['user', 'email'], message: 'x', input: S }],
    ['Zod path as a string', { path: 'password', input: S }],
    ['query config with a comment', { text: '/* c */ insert into t values ($1)', values: [S] }],
    ['query config with a line comment', { text: '-- c\nselect * from t where a = $1', values: [S] }],
    ['query config of a call', { text: 'call f($1)', values: [S] }],
  ])('%s', (_name, value) => {
    expect(shows(value)).toBe(false);
  });

  it.each([
    `Ключ "(login)=(${S})" уже существует.`,
    `ОШИБКА: повторяющееся значение ключа нарушает ограничение уникальности "u"\nПОДРОБНОСТИ: Ключ "(login)=(${S})" уже существует.`,
    `Ключ (owner_id)=(${S}) отсутствует в таблице "users".`,
    `Ошибочная строка содержит (1, ${S}, null).`,
    `неверный синтаксис для типа uuid: "${S}"`,
    `неверное значение для перечисления role: "${S}"`,
    `Failed query: select f($1)\nparams: ${S}`,
    `Failed query: call f($1)\nparams: ${S}`,
  ])('server text %#', (text) => {
    expect(redactText(text).includes(S)).toBe(false);
  });

  it('a system error code is not a SQLSTATE', () => {
    for (const code of ['EPIPE', 'EPERM', 'EACCES']) {
      const error = Object.assign(new Error('write failed'), { code, value: 'check-7', detail: 'socket closed' });
      expect(redact(error)).toMatchObject({ code, value: 'check-7', detail: 'socket closed' });
    }
  });
});

describe('the reserve: a string may not cost more than its share', () => {
  it('two hostile strings before the error leave the error readable', () => {
    for (const unit of ['k:pin ', 'a=', 'password: ', 'name=']) {
      const record = { a: unit.repeat(3600), b: unit.repeat(4500), err: new Error('the reason', { cause: new Error('the cause') }) };
      expect(redact(record)).toMatchObject({ err: { name: 'Error', message: 'the reason', cause: { message: 'the cause' } } });
    }
  });

  it('an error with a long message and a long stack keeps its name, its cause and the next error', () => {
    const first = new Error('m '.repeat(5_000), { cause: new Error('the cause') });
    first.stack = 's\n'.repeat(5_000);
    // Ordinary text first, as much as the part outside of the reserve takes.
    const before = Array.from({ length: 4 }, () => 'word '.repeat(3_300));
    const out = redact({ before, first, second: new Error('the second') });
    expect(out).toMatchObject({ first: { name: 'Error', cause: { message: 'the cause' } }, second: { message: 'the second' } });
  });

  it('a hostile string inside an error cannot take the whole reserve', () => {
    const before = Array.from({ length: 3 }, () => 'k:pin '.repeat(5_000));
    const errors = Array.from({ length: 6 }, (_, i) => new Error(i < 4 ? 'k:pin '.repeat(1_300) : `reason ${i}`));
    expect(redact({ before, errors })).toMatchObject({ errors: [{}, {}, {}, {}, { message: 'reason 4' }, { message: 'reason 5' }] });
  });

  it('the step limit of one call is respected', () => {
    const steps = redactTextMetered('k:pin '.repeat(5_000), 32_768, 1_000).steps;
    expect(steps).toBeLessThanOrEqual(1_000 + 64);
    expect(redactTextMetered('k:pin '.repeat(5_000), 32_768, 1_000).text).toBe('[truncated]');
    expect(MAX_STEPS).toBeGreaterThan(RESERVE_STEPS);
  });
});

describe('review 4: a bracket inside a bound value does not end the list', () => {
  const error = Object.assign(new Error('duplicate key value violates unique constraint "u"'), {
    // Only the query and its parameters: no other mark of a database error helps.
    sql: 'insert into "users" ("a","b","c") values ($1,$2,$3)', parameters: ['a]', 'y'.repeat(70), S],
  });

  it('util.inspect of the error', () => {
    const text = inspect(error, { depth: 5 });
    expect(text.includes(S)).toBe(true);
    expect(redactText(text).includes(S)).toBe(false);
  });

  it('indented JSON of the error', () => {
    const text = JSON.stringify({ ...error, message: error.message }, null, 2);
    expect(text.includes(S)).toBe(true);
    expect(redactText(text).includes(S)).toBe(false);
  });

  it('a list of bindings across lines', () => {
    expect(redactText(`bindings: [\n "a]",\n "${S}"\n]\nnext line stays`)).toBe('bindings:[redacted]\nnext line stays');
  });
});

describe('follow-up 2: content cannot hide what follows it', () => {
  it('parameters hide their line, not the lines after it', () => {
    expect(redactText(`params: ["${S}"]\nnext line stays`)).toBe('params:[redacted]\nnext line stays');
    expect(redactText(`insert into t values ($1)\nparams: ${S},\n${S}\nnext line stays`)).toBe('insert into t values ($1)\nparams:[redacted]\nnext line stays');
  });

  it('a word after a BEGIN line is not key material unless an END follows', () => {
    expect(redact({ a: '-----BEGIN PRIVATE KEY-----', b: 'note' })).toMatchObject({ b: 'note' });
    expect(redact(['-----BEGIN PRIVATE KEY-----', 'note', 'other'])).toEqual(['[redacted]', 'note', 'other']);
    // With an END, the short last line of a key goes too, and so does an empty line.
    expect(redact(['-----BEGIN PRIVATE KEY-----', `MIIB${S}0123456789`, '', 'abcd', '-----END PRIVATE KEY-----', 'after'])).toEqual([
      '[redacted]', '[redacted]', '[redacted]', '[redacted]', '[redacted]', 'after',
    ]);
  });

  it('a BEGIN line in a field of its own hides only key material after it', () => {
    const record = { name: '-----BEGIN PRIVATE KEY-----', ip: '10.0.0.7', user: 'anna', note: 'login from a new device' };
    expect(redact(record)).toMatchObject({ ip: '10.0.0.7', user: 'anna', note: 'login from a new device' });
    expect(redact(['-----BEGIN PRIVATE KEY-----', 'MIIBabc+/=', S, '-----END PRIVATE KEY-----', 'after'])).toEqual([
      '[redacted]', '[redacted]', '[redacted]', '[redacted]', 'after',
    ]);
    expect(redact(['before stays', 'MIIBabc', S, '-----END PRIVATE KEY-----'])).toEqual(['before stays', '[redacted]', '[redacted]', '[redacted]']);
  });
});

describe('follow-up 6', () => {
  it('percent-encoded Cyrillic names are decoded', () => {
    const name = encodeURIComponent('пароль');
    for (const text of [`${name}=${S}`, `?a=1&${name}=${S}&b=2`, `${encodeURIComponent('токен')}%3D${S}`]) {
      expect(redactText(text).includes(S)).toBe(false);
    }
    expect(redactText('/search?q=%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82')).toBe('/search?q=%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82');
  });

  it('the hidden part is mapped back exactly, also after a run of encoded characters and when encoded twice', () => {
    const name = encodeURIComponent('пароль');
    expect(redactText(`${name}=${S} tail`)).toBe(`${name}=[redacted] tail`);
    expect(redactText(`a=${encodeURIComponent('привет')} ${name}=${S} tail`)).toBe(`a=${encodeURIComponent('привет')} ${name}=[redacted] tail`);
    const twice = name.replaceAll('%', '%25');
    expect(redactText(`x ${twice}=${S} tail`)).toBe(`x ${twice}=[redacted] tail`);
  });

  it('a private key kept as lines in a Map', () => {
    const map = new Map<string, string>([['l0', '-----BEGIN PRIVATE KEY-----'], ['l1', `MIIB${S}`], ['l2', '-----END PRIVATE KEY-----'], ['l3', 'after']]);
    expect(shows(map)).toBe(false);
    expect(JSON.stringify(redact(map))).toContain('after');
  });

  it('in text all names of one object count, not only the nearest', () => {
    for (const text of [`{"name":"X-Api-Key","in":"x","key":"region","value":"${S}"}`, `{"key":"region","value":"${S}","name":"X-Api-Key"}`]) {
      expect(redactText(text).includes(S)).toBe(false);
    }
  });
});

describe('follow-up 7: all work of a call is paid from its budget', () => {
  it('SQL and PEM checks stop when the budget is used up', () => {
    const sql = `select * from t where a = '${'x'.repeat(30_000)}'`;
    const list = Array.from({ length: 400 }, () => ({ sql }));
    const out = JSON.stringify(createRedactor({ maxEntries: 1000, maxNodes: 100_000 })(list));
    expect(out).toContain('[truncated]');
    const pems = Array.from({ length: 400 }, () => `-----BEGIN PRIVATE KEY-----${'A'.repeat(30_000)}`);
    expect(JSON.stringify(createRedactor({ maxEntries: 1000, maxNodes: 100_000 })(pems))).toContain('[redacted]');
  });
});
