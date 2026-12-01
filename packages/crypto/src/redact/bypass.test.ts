// Dedicated pass over ways around the redaction. S stands for the secret; titles carry only the number of the case.
import { describe, expect, it } from 'vitest';
import { redact, redactText } from './index.ts';
import { redactSql } from './database.ts';

const S = 'Zq7xVwKfT';
const lines = (...parts: string[]): string => parts.join('\n');
const pemLines = ['-----BEGIN PRIVATE KEY-----', `MIIB${S}`, S, '-----END PRIVATE KEY-----'];

function leaks(text: string): boolean {
  return redactText(text).includes(S);
}

function shows(value: unknown): boolean {
  return JSON.stringify(redact(value)).includes(S);
}

/** The helper itself can fail: an unremarkable text comes back with S in it. */
it('control: text without a reason to hide stays', () => {
  expect(leaks(`disk ${S} is full`)).toBe(true);
  expect(shows({ note: `disk ${S} is full`, list: [`a ${S}`] })).toBe(true);
});

describe('name and value pairs in text', () => {
  it.each([
    `{"k":"X-Api-Key","v":"${S}"}`,
    `{"name":"password","value":"${S}"}`,
    `{"value":"${S}","name":"password"}`,
    `{"value":"${S}","type":"x","enabled":true,"name":"db_password"}`,
    `{"key": "access_token", "type": "text", "value": "${S}"}`,
    `{"header":"Authorization","value":"Token ${S}"}`,
    `{"headers":[{"k":"Accept","v":"json"},{"k":"X-Api-Key","v":"${S}"},{"k":"Host","v":"h"}]}`,
    `{"name":"token","values":["${S}"]}`,
    `{"name":"--password","value":"${S}"}`,
    `{"name":"Telegram bot token","value":"${S}"}`,
    `{ k: 'X-Api-Key', v: '${S}' }`,
    `{ name: 'password', value: '${S}' }`,
    `{\\"k\\":\\"X-Api-Key\\",\\"v\\":\\"${S}\\"}`,
    `name=password value=${S}`,
    `name: password, value: ${S}`,
    lines('- name: DB_PASSWORD', `  value: ${S}`),
    lines('- name: DB_PASSWORD', `  value: "${S} x"`),
    `{"param":"api_key","value":"${S}"}`,
    `{"field":"secret","data":"${S}"}`,
    `{"name":"code","value":"${S}"}`,
    `["Authorization","Token ${S}"]`,
    `[ "Authorization" , "Token ${S}" ]`,
    `["Host","h","Cookie","${S}"]`,
    `[["host","h"],["x-api-key","${S}"]]`,
    `('Authorization', 'Token ${S}')`,
    `["psql","--password","${S}"]`,
    `[ 'psql', '--password', '${S}' ]`,
    lines('[', "  'Authorization',", `  'Token ${S}'`, ']'),
    `[\\"Authorization\\",\\"Token ${S}\\"]`,
    `["code","${S}"]`,
    lines('Content-Disposition: form-data; name="password"', '', S, '--x--'),
    ['Content-Disposition: form-data; name="token"', 'Content-Type: text/plain', '', S, '--x--'].join('\r\n'),
  ])('case %#', (text) => {
    expect(text.includes(S)).toBe(true);
    expect(leaks(text)).toBe(false);
  });

  it('ordinary pairs stay readable', () => {
    for (const text of ['{"name":"host","value":"db-1"}', '{"k":"Accept","v":"json"}', '["psql","--host","db-1"]', '["code","not_found"]', '{"name":"code","value":"not_found"}']) {
      expect(redactText(text)).toBe(text);
    }
  });
});

describe('password hashes', () => {
  it.each([
    `$argon2id$v=19$m=65536,t=3,p=4$c2FsdHNhbHQ$${S}`,
    `$argon2i$v=19$m=65536,t=3,p=4$${S}`,
    `$2b$12$abcdefghijklmnopqrstuv${S}`,
    `$2y$10$abcdefghijklmnopqrstuv${S}`,
    `$2a$10$${S}`,
    `$scrypt$ln=16,r=8,p=1$c2FsdA$${S}`,
    `$s0$e0801$c2FsdA==$${S}`,
    `$7$C6..../....$${S}`,
    `$6$rounds=5000$salt$${S}`,
    `$5$salt$${S}`,
    `$1$salt$${S}`,
    `$y$j9T$salt$${S}`,
    `$apr1$salt$${S}`,
    `pbkdf2_sha256$600000$salt$${S}`,
    `pbkdf2:sha256:600000$salt$${S}`,
    `scrypt:32768:8:1$salt$${S}`,
    `SCRAM-SHA-256$4096:c2FsdA==$${S}:x`,
    `{SSHA}${S}abcd`,
    'md5' + '0123456789abcdef'.repeat(2),
  ])('case %#', (hash) => {
    const tail = hash.slice(-9);
    for (const text of [hash, `row (1, ${hash}) rejected`, `"${hash}"`, `x=${hash}`]) expect(redactText(text).includes(tail)).toBe(false);
    expect(JSON.stringify(redact([hash, { column: hash }])).includes(tail)).toBe(false);
  });

  it('placeholders and prices are not hashes', () => {
    for (const text of ['where id = $1 and org_id = $2', 'costs $1 or $2']) expect(redactText(text)).toBe(text);
  });
});

describe('database error texts', () => {
  const stack = lines('    at run (/app/src/db.ts:12:5)', '    at next (/app/src/db.ts:13:5)');
  it.each([
    lines('Failed query: insert into "users" ("name") values ($1)', `params: ${S},x`),
    lines('Failed query: insert into "users" ("name") values ($1)', `params: a,`, `${S},x`, stack),
    lines('update t set a = $1', 'params: a', '    at forged (/x.ts:1:1)', S, stack),
    `DETAIL:  parameters: $1 = '1', $2 = '${S}'`,
    `unnamed portal with parameters: $1 = '${S}'`,
    `insert into t values (?) - bindings: ["${S}"]`,
    `Executing (default): INSERT INTO "users" ("name") VALUES ($1); "${S}"`,
    `Executing (default): SELECT "id" FROM "users" WHERE "name" = '${S}';`,
    `Executing (2f6a-uuid): UPDATE "users" SET "name"=$1 WHERE "id" = $2; "a; b", "${S}"`,
    `Key (name)=(${S}) already exists.`,
    `Key (org_id, name)=(1, ${S}) already exists.`,
    `Key (name)=(x) already exists. ${S}) already exists.`,
    `Key (lower(name::text))=(${S}) is still referenced from table "t".`,
    `Key (owner_id)=(${S}) is not present in table "users".`,
    `Key (name)=(${S}`,
    `Failing row contains (1, ${S}, null).`,
    lines('Failing row contains (1, a', `${S}, null).`, stack),
    `invalid input syntax for type uuid: "${S}"`,
    `invalid input syntax for type json: "a "${S}" b"`,
    `invalid input value for enum role: "${S}"`,
    `Duplicate entry '${S}' for key 'users.name'`,
    `date/time field value out of range: "${S}"`,
    `insert into users (name) values ('${S}')`,
    `INSERT INTO users (name) VALUES ('it''s ${S}')`,
    `update users set name = '${S}' where id = 1`,
    `select * from users where name = '${S}'`,
    `alter user app with password '${S}'`,
    `CREATE USER app IDENTIFIED BY '${S}'`,
    `SELECT pg_authenticate('x', '${S}') FROM t`,
  ])('case %#', (text) => {
    expect(text.includes(S)).toBe(true);
    expect(leaks(text)).toBe(false);
  });

  it('the stack and the structure of the error stay', () => {
    const out = redactText(lines('Failed query: insert into "users" ("name") values ($1)', 'params: abc', stack));
    expect(out).toBe(lines('Failed query: insert into "users" ("name") values ($1)', 'params:[redacted]', stack));
    expect(redactText('Key (name)=(abc) already exists.')).toBe('Key (name)=([redacted]) already exists.');
    expect(redactText('duplicate key value violates unique constraint "users_name_key"')).toBe('duplicate key value violates unique constraint "users_name_key"');
    expect(redactText("we don't select from the list, it's broken")).toContain("we don't select");
  });
});

describe('redactSql', () => {
  it.each([
    [`select * from "t" where a = '${S}' and b = 5 and c = $1`, `select * from "t" where a = '[redacted]' and b = [redacted] and c = $1`],
    [`select '${S}', 'it''s ${S}', ''`, `select '[redacted]', '[redacted]', '[redacted]'`],
    [`select "o'brien", '${S}'`, `select "o'brien", '[redacted]'`],
    [`select 'a"b', '${S}'`, `select '[redacted]', '[redacted]'`],
    [`select '${S}`, `select '[redacted]'`],
    [`select a1, t2.b3 from t2 limit 10`, 'select a1, t2.b3 from t2 limit [redacted]'],
    [`select 1 -- don't\n, '${S}'`, '[redacted]'],
    [`select /* ' */ '${S}'`, '[redacted]'],
    [`select E'a\\'${S}'`, '[redacted]'],
    [`select $$${S}$$`, '[redacted]'],
    [`select $x$${S}$x$`, '[redacted]'],
    [`select 1 # '\n '${S}'`, '[redacted]'],
  ])('case %#', (sql, expected) => {
    expect(redactSql(sql)).toBe(expected);
  });
});

describe('aligned output and tables', () => {
  it.each([
    `Password    ${S}`,
    `  db_password\t${S}`,
    `Token:      ${S} and ${S}`,
    `password ....... ${S}`,
    `password | ${S}`,
    `password -> ${S}`,
    `password → "${S} x"`,
    `secret -> '${S}'`,
    `login failed: password -> ${S} at once`,
    `set (password)=${S}`,
    `fn(token) = ${S}`,
    lines(' id | password | name', '----+----------+------', `  1 | ${S} | anna`, `  2 | x | ${S}`),
    lines('-[ RECORD 1 ]-', 'id       | 1', `password | ${S}`),
    lines('NAME     TOKEN     AGE', `one      ${S}   5d`, `two      ${S}   6d`),
    lines('id,password,name', `1,${S},anna`, `2,x,${S}`),
    lines('id\tsecret', `1\t${S}`),
    lines('id;api_key', `1;${S}`),
    ['id,password', `1,${S}`, `2,${S}`].join('\r\n'),
    lines('"id","password"', `"1","${S}"`),
    `the password "${S}" is wrong`,
    `token '${S}' is unknown`,
    `invalid token \`${S}\``,
  ])('case %#', (text) => {
    expect(text.includes(S)).toBe(true);
    expect(leaks(text)).toBe(false);
  });

  it('a table ends with an empty line, other tables stay', () => {
    const table = lines(' id | name', '----+------', '  1 | anna');
    expect(redactText(table)).toBe(table);
    expect(redactText(lines('id,password', '1,x', '', 'after'))).toBe(lines('id,password', '[redacted]', '', 'after'));
    expect(redactText('Status      ok')).toBe('Status      ok');
  });
});

describe('encoded text', () => {
  const percent = (text: string): string => [...text].map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
  const unicode = (text: string): string => [...text].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
  it.each([
    `pass%77ord=${S}`,
    `${percent('password')}=${S}`,
    `?a=1&${percent('access_token')}=${S}`,
    `user%5Bpassword%5D=${S}`,
    `password%3D${S}`,
    `password%3d${S}`,
    `%7B%22password%22%3A%22${S}%22%7D`,
    `pass%2577ord=${S}`,
    `url=https%3A%2F%2Fu%3A${S}%40h%2F`,
    `postgres:%2F%2Fu:${S}@h/db`,
    `{"${unicode('password')}":"${S}"}`,
    `{"p\\u0061ssword":"${S}"}`,
    `\\x70assword=${S}`,
    `{&quot;password&quot;:&quot;${S}&quot;}`,
    `password&#61;${S}`,
    `password&#x3d;${S}`,
    `pass\u200bword=${S}`,
    `pass\u00adword: ${S}`,
    `ｐａｓｓｗｏｒｄ=${S}`,
    `password＝${S}`,
    `\u001b[31mpassword\u001b[0m=${S}`,
    `\u001b[1mtoken\u001b[0m:\u001b[32m ${S}\u001b[0m`,
    `Authorization%3A%20Bearer%20${S}`,
    `line one\\nCookie: a=1; ${S}\\nline two`,
    `%2522password%2522%253A%2522${S}%2522`,
  ])('case %#', (text) => {
    expect(text.includes(S)).toBe(true);
    expect(leaks(text)).toBe(false);
  });

  it('encoding alone hides nothing, and the original text is kept around the hidden part', () => {
    for (const text of ['GET /a%20b?c=%D0%B0 200', 'C:\\new\\table', 'caf\\u00e9 &amp; bar', '100%25']) expect(redactText(text)).toBe(text);
    expect(redactText(`a%20b pass%77ord=${S} c%20d`)).toBe('a%20b pass%77ord=[redacted] c%20d');
    expect(redactText(`x \u001b[31mpassword\u001b[0m=${S} y`)).toBe('x \u001b[31mpassword\u001b[0m=[redacted] y');
  });
});

describe('codes', () => {
  it('in lists and collections', () => {
    const code = '004217';
    for (const value of [
      { code: [code] }, { codes: [code] }, { code: [[code]] }, { codes: [{ v: code }] }, { codes: new Set([code]) }, { code: new Map([[1, code]]) },
      ['code', code], ['--code', code], [['code', code]], { name: 'code', value: code }, { code: 4_217_000 }, new Map([['code', code]]),
      { 'код': code },
    ]) {
      expect(JSON.stringify(redact(value))).not.toMatch(/4217/);
    }
    for (const text of [`["code","${code}"]`, `{"codes":["${code}"]}`, `code%3D${code}`, `{"name":"code","value":"${code}"}`, `код: ${code}`]) {
      expect(redactText(text)).not.toMatch(/4217/);
    }
  });

  it('error codes stay', () => {
    expect(redact(['code', 'not_found'])).toEqual(['code', 'not_found']);
    expect(redact({ name: 'code', value: 'not_found' })).toEqual({ name: 'code', value: 'not_found' });
  });
});

describe('private keys as lines', () => {
  it('in lists, sets, objects and nested containers', () => {
    expect(shows(pemLines)).toBe(false);
    expect(shows({ a: { b: pemLines } })).toBe(false);
    expect(shows(new Set(pemLines))).toBe(false);
    expect(shows(Object.fromEntries(pemLines.map((line, i) => [`line${i}`, line])))).toBe(false);
    expect(shows(['x', ...pemLines.slice(0, 3)])).toBe(false);
    expect(shows(pemLines.slice(1))).toBe(false);
    expect(shows([...pemLines, ...pemLines])).toBe(false);
    expect(shows([`${pemLines.join('\n')}\n${pemLines[0] ?? ''}`, S])).toBe(false);
  });

  it('what follows END and other PEM blocks stay', () => {
    expect(redact([pemLines.join('\n'), 'after'])).toEqual(['[redacted]', 'after']);
    expect(redact(['a', ...pemLines, 'after'])).toEqual(['a', '[redacted]', '[redacted]', '[redacted]', '[redacted]', 'after']);
    const certificate = ['-----BEGIN CERTIFICATE-----', 'MIIBabc', '-----END CERTIFICATE-----'];
    expect(redact(certificate)).toEqual(certificate);
  });

  it('a key printed as an array, indented or with a prefix, and a PuTTY key', () => {
    for (const text of [
      JSON.stringify(pemLines), pemLines.map((line) => `    ${line}`).join('\n'), pemLines.map((line) => `12:00 | ${line}`).join('\n'),
      lines('PuTTY-User-Key-File-3: ssh-ed25519', 'Private-Lines: 1', S), lines('Private-Lines: 1', S, 'Private-MAC: x'),
    ]) {
      expect(leaks(text)).toBe(false);
    }
  });
});

describe('keys and addresses of other services', () => {
  it.each([
    `https://hooks.slack.com/services/T000/B000/${S}`,
    `https://hooks.slack.com/workflows/T000/${S}`,
    `https://discord.com/api/webhooks/123/${S}`,
    `https://discordapp.com/api/v10/webhooks/123/${S}`,
    `https://x.webhook.office.com/webhookb2/${S}`,
    `https://example.com/webhook/abcdefgh${S}`,
    `https://example.com/hooks/abcdefgh${S}`,
    `webhook_url=${S}`,
    `AKIA${'A'.repeat(12)} aws_secret_access_key=${S}`,
    `aws_access_key_id = ${S}`,
    `sk_live_${S}`,
    `sk-${S}abcdef`,
    `npm_${S}abcdef`,
    `AIza${S}abcdef`,
    `SG.${S}abcd.efgh`,
    `https://h/blob?sv=1&sig=${S}`,
    `AccountKey=${S}`,
    `github_pat_${S}abc`,
  ])('case %#', (text) => {
    expect(leaks(text)).toBe(false);
  });

  it('access key ids of AWS', () => {
    for (const prefix of ['AKIA', 'ASIA']) expect(redactText(`id ${prefix}IOSFODNN7EXAMPLE x`)).toBe('id [redacted] x');
  });
});

describe('command lines', () => {
  it.each([
    `curl -u admin:${S} https://h`,
    `curl -u "admin:${S} x" https://h`,
    `curl -u 'admin:${S}' https://h`,
    `curl -uadmin:${S} https://h`,
    `curl --user admin:${S} https://h`,
    `curl --user=admin:${S} https://h`,
    `curl --proxy-user admin:${S} https://h`,
    `/usr/bin/curl -s -u admin:${S} https://h`,
    `http -u admin:${S} h`,
    `mysql -uroot -p${S} db`,
    `mysqldump -h db -p${S} x`,
    `sshpass -p ${S} ssh h`,
    `redis-cli -h h -a ${S} ping`,
    `docker login -u u -p ${S} r`,
    `ldapsearch -x -w ${S}`,
    `["curl","-u","admin:${S}"]`,
    `[ 'mysql', '-p${S}' ]`,
    `[ 'redis-cli', '-a', '${S}' ]`,
    `psql "host=h password=${S}"`,
    `export TOKEN=${S} && run`,
    `cmd --token="${S}"`,
    `cmd --token '${S} x'`,
  ])('text %#', (text) => {
    expect(text.includes(S)).toBe(true);
    expect(leaks(text)).toBe(false);
  });

  it.each([
    [['curl', '-u', `admin:${S}`]], [['curl', `-uadmin:${S}`]], [['curl', '--user', `admin:${S}`]], [['/usr/bin/mysql', `-p${S}`]],
    [['redis-cli', '-a', S]], [['sshpass', '-p', S]], [['http', '-u', `a:${S}`]], [['cmd', '--token', S]],
  ])('argv %#', (argv) => {
    expect(shows(argv)).toBe(false);
    expect(shows({ spawnargs: argv })).toBe(false);
  });

  it('ordinary options stay', () => {
    for (const text of ['mkdir -p /tmp/a', 'sort -u file', 'docker ps -a', 'curl -s https://h/health']) expect(redactText(text)).toBe(text);
    expect(redact(['mkdir', '-p', '/tmp/a'])).toEqual(['mkdir', '-p', '/tmp/a']);
  });
});

describe('structures', () => {
  it.each<[string, unknown]>([
    ['a Buffer after JSON.parse', JSON.parse(JSON.stringify({ blob: Buffer.from(S) }))],
    ['pair with the value first', { value: S, name: 'password' }],
    ['pair of a field', { field: 'api_key', data: S }],
    ['pair with an option name', { name: '--password', value: S }],
    ['query values', { text: 'insert into t values ($1)', values: [S] }],
    ['parameter lists', { params: [S], bindings: [S], parameters: { a: S } }],
    ['names of a full-width alphabet', { 'ｐａｓｓｗｏｒｄ': S }],
    ['webhook_url', { webhook_url: S }],
    ['salt, seed, sig', { salt: S, seed: S, sig: S }],
    ['name with separators', { 'pass-word': S, 'PASS.WORD': S, 'p_a_s_s_w_o_r_d': S }],
  ])('%s', (_name, value) => {
    const out = JSON.stringify(redact(value));
    expect(out.includes(S)).toBe(false);
    expect(out.includes([...Buffer.from(S)].join(','))).toBe(false);
  });

  it('route parameters stay readable', () => {
    expect(redact({ params: { org: 'acme', id: '5' } })).toEqual({ params: { org: 'acme', id: '5' } });
  });

  it('DOMException: name and message are getters of the prototype', () => {
    const error = new DOMException(`aborted password=${S}`, 'AbortError');
    const out = redact(error);
    expect(out).toMatchObject({ name: 'AbortError', message: 'aborted password=[redacted]' });
    expect(JSON.stringify(out).includes(S)).toBe(false);
    expect(redact(AbortSignal.abort().reason)).toMatchObject({ name: 'AbortError', message: 'This operation was aborted' });
    expect(redact(new Error('x', { cause: new DOMException('why', 'TimeoutError') }))).toMatchObject({ cause: { name: 'TimeoutError', message: 'why' } });
    // Only inherits from the prototype: the getters refuse it.
    expect(redact({ a: Object.create(DOMException.prototype) as unknown })).toEqual({ a: {} });
  });
});
