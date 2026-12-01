// The cost is measured in character visits, so these tests do not depend on the speed or the load of the machine.
import { describe, expect, it } from 'vitest';
import { createRedactor, redact, redactText } from './index.ts';
import { MAX_SCANNED_CHARS, MAX_STEPS, RESERVE_CHARS } from './deep.ts';
import { Meter, BudgetError, Scan, endOfLine, findValue } from './scan.ts';
import { MAX_TEXT_LENGTH, redactTextMetered, STEPS_PER_CHAR, TRUNCATED } from './text.ts';

/** Units that make a backtracking or rescanning implementation quadratic when they are repeated. */
const UNITS = [
  'a', ' ', '\n', '\\', '"', "'", '`', ':', '=', '@', '-', '<', '.', '0', '_', '|', ',', '\t', 'eyJ', '://', 'a://', '://\t', 'code=', 'code=a&',
  'code:"a', 'password=', 'password: ', 'password:"', "password='", 'password:\\"', 'password=\\', 'token={', 'token=[', '--token ', '--token " ',
  '--a', 'dz_ci_', 'dz_a', 'Bearer ', 'bearer a', 'a@', '@a', 'a.b@', '123456:', '1234567890', '-----BEGIN ', '-----BEGIN PRIVATE KEY-----',
  '-----END PRIVATE KEY-----', '<a', '<token>', '<a ', 'gh', 'ghp_', 'xoxa-', ':active:', 'eyJ.', 'eyJaaaaaaaa.', 'a:', 'я:', '"password":"a","x":',
  'авторизация', 'authorization:', 'cookie=', 'x.ts:1:', 'token.ts:1 ', 'name=', 'name="', 'name:password ', 'value=', 'value:"a"', '"k":"token","v":',
  'form-data; name="token"', '["token",', '"token",', "('token', ", 'token "', "token '", 'token -> ', 'token → ', 'curl ', 'curl -u ', 'curl -ua:',
  '-u a:', 'mysql -p', 'id,token\n', 'id | token\n', 'token  x\n', 'a  b\n', '%41', '%25', '%2541', '\\u0041', '\\n', '&amp;', '\u200b', '\u001b[1m',
  'ｐ', '$2b$', '$argon2id$', '$1$', 'params:', 'params: \n    at x', 'Key (a)=(', ') already exists', 'failing row contains (', "insert into '",
  'Executing (a):', 'Executing (a): ;', 'invalid input syntax "', 'SequelizeX sql:', "SequelizeX sql: '", 'validatorKey value:', 'md5', 'sk-', 'AKIA',
  '{SSHA}', 'pbkdf2$', 'hooks.slack.com/', '/hook/', 'PuTTY-User-Key-File-', 'password.......', 'select from ', '\r\n', "''", '\\"', 'a=b:',
] as const;

describe('cost of one text', () => {
  it.each(UNITS)('is linear for a repeated unit %#', (unit) => {
    const repeat = (length: number): number => redactTextMetered(`${unit.repeat(Math.floor(length / unit.length))}`).steps;
    const length = MAX_TEXT_LENGTH / 4;
    const full = repeat(length);
    // Twice the length costs at most about twice the steps (a quadratic scan would cost four times).
    expect(full).toBeLessThanOrEqual(2.6 * repeat(length / 2) + 5_000);
    expect(full).toBeLessThanOrEqual(STEPS_PER_CHAR * length * 0.75);
  });

  it('ordinary text is far from the budget and is not dropped', () => {
    const line = '2026-12-01T10:00:00Z info check INC-147 failed: HTTP 503 in 1204 ms, url=https://api.example.com/health?x=1 (attempt 2 of 3)\n';
    const { text, steps } = redactTextMetered(line.repeat(200));
    expect(text).toBe(line.repeat(200));
    expect(steps).toBeLessThan(0.25 * STEPS_PER_CHAR * line.length * 200);
  });

  it('a text over its budget is dropped, not returned half scanned', () => {
    const meter = new Meter(10);
    meter.tick(10);
    expect(() => meter.tick(1)).toThrow(BudgetError);
    const scan = new Scan('x'.repeat(50), new Meter(40));
    expect(() => endOfLine(scan, 0)).toThrow(BudgetError);
    expect(() => findValue(new Scan(`"${'x'.repeat(50)}"`, new Meter(40)), 0, false)).toThrow(BudgetError);
  });
});

describe('cost of one value', () => {
  it('the strings of one call share a budget', () => {
    const word = 'word '.repeat(1000);
    const out = redact(Array.from({ length: 50 }, () => word));
    const list = Array.isArray(out) ? out : [];
    // The rest of the budget is kept back for errors.
    const complete = Math.floor((MAX_SCANNED_CHARS - RESERVE_CHARS) / word.length);
    expect(list.slice(0, complete).every((item) => item === word)).toBe(true);
    expect(list.slice(complete).every((item) => item === TRUNCATED)).toBe(true);
    expect(list).toHaveLength(50);
  });

  it('also the steps: expensive strings stop earlier than cheap ones', () => {
    const costly = UNITS.map((unit) => unit.repeat(Math.floor(8_000 / unit.length)));
    const steps = costly.map((text) => redactTextMetered(text).steps);
    const worst = costly[steps.indexOf(Math.max(...steps))] ?? '';
    const list = redact(Array.from({ length: 16 }, () => worst));
    const scanned = Array.isArray(list) ? list.filter((item) => item !== TRUNCATED).length : 0;
    // The budget may be exceeded by one string at most.
    expect((scanned - 1) * Math.max(...steps)).toBeLessThanOrEqual(MAX_STEPS);
    expect(scanned).toBeGreaterThan(0);
  });

  it('a shared tree does not explode: the number of visited values is bounded', () => {
    let wide: unknown = 'x';
    for (let i = 0; i < 30; i += 1) wide = [wide, wide];
    const text = JSON.stringify(createRedactor({ maxDepth: 32, maxNodes: 500 })(wide));
    expect(text.split(',').length).toBeLessThanOrEqual(501);
  });
});

it('the limit of a text: exactly, and one more', () => {
  expect(redactText('x'.repeat(MAX_TEXT_LENGTH))).toHaveLength(MAX_TEXT_LENGTH);
  expect(redactText('x'.repeat(MAX_TEXT_LENGTH + 1))).toBe(TRUNCATED);
});
