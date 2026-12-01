import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canSubmitRegistration, isValidEmail, normalizeEmail, passwordLength, passwordStrength, validatePassword } from './index.ts';

test('email mask from README', () => {
  for (const ok of ['a@b.co', 'you@company.ru', ' a@b.c ', 'a.b+c@d.e.f']) assert.equal(isValidEmail(ok), true, ok);
  for (const bad of ['', 'a', 'a@b', 'a@b.', '@b.c', 'a b@c.d', 'a@@b.c', 'a@b@c.d']) assert.equal(isValidEmail(bad), false, bad);
  assert.equal(isValidEmail(`${'a'.repeat(250)}@b.cc`), false);
});

test('a malicious email that reaches the mask is rejected quickly', () => {
  // 254 characters pass the length check, so the mask itself runs on a failing input.
  const reaches = `a@${'.'.repeat(250)} b`;
  assert.ok(reaches.length <= 254);
  const started = performance.now();
  assert.deepEqual(normalizeEmail(reaches), { ok: false, error: 'email_invalid' });
  assert.ok(performance.now() - started < 200);
  assert.deepEqual(normalizeEmail(`a@${'.'.repeat(100_000)}`), { ok: false, error: 'email_too_long' });
});

test('normalizeEmail returns the stored form and rejects hidden characters', () => {
  assert.deepEqual(normalizeEmail('  You@Company.RU '), { ok: true, value: 'You@company.ru' });
  assert.deepEqual(normalizeEmail('cafe\u0301@x.io'), { ok: true, value: 'café@x.io' });
  for (const bad of ['a\u200b@b.co', 'a@b\u202e.co', 'a\u0000@b.co', 'a@b.co\u2028x', 'a\tb@c.de', '\ufeffa@b.co']) {
    assert.deepEqual(normalizeEmail(bad), { ok: false, error: 'email_invalid_chars' }, JSON.stringify(bad));
  }
});

test('password length counts code points', () => {
  assert.equal(passwordLength('abc'), 3);
  assert.equal(passwordLength('😀😀😀'), 3);
  // 6 emoji are 12 UTF-16 units but only 6 characters.
  assert.deepEqual(validatePassword('😀😀😀😀😀😀', 'a@b.c'), ['password_too_short']);
  assert.deepEqual(validatePassword('😀'.repeat(12), 'a@b.c'), []);
  assert.deepEqual(validatePassword('a'.repeat(11), 'a@b.c'), ['password_too_short']);
  assert.deepEqual(validatePassword('a'.repeat(12), 'a@b.c'), []);
});

test('password must not equal the email', () => {
  assert.deepEqual(validatePassword('long.name@company.ru', 'long.name@company.ru'), ['password_equals_email']);
  assert.deepEqual(validatePassword('Long.Name@Company.ru', ' long.name@company.ru '), ['password_equals_email']);
  assert.deepEqual(validatePassword('long.name@company.ru!', 'long.name@company.ru'), []);
});

test('password equal to the email is found after NFKC, case and spaces', () => {
  assert.deepEqual(validatePassword('ｌｏｎｇ.ｎａｍｅ@company.ru', 'long.name@company.ru'), ['password_equals_email']);
  assert.deepEqual(validatePassword('LONG.NAME@COMPANY.RU  ', 'long.name@company.ru'), ['password_equals_email']);
  assert.deepEqual(validatePassword('cafe\u0301-cafe@x.io', 'café-café@x.io'), []);
  assert.deepEqual(validatePassword('café.long.name@x.io', 'cafe\u0301.long.name@x.io'), ['password_equals_email']);
});

test('password upper bound', () => {
  assert.deepEqual(validatePassword('a'.repeat(257), 'a@b.c'), ['password_too_long']);
  assert.deepEqual(validatePassword('a'.repeat(256), 'a@b.c'), []);
});

test('strength meter has 4 segments', () => {
  const s = (p: string, e = 'a@b.c') => passwordStrength(p, e).segments;
  assert.equal(s(''), 0);
  assert.equal(s('abc'), 1);
  assert.equal(s('aaaaaaaaaaaa'), 2);
  assert.equal(s('abcdefghijkl'), 2);
  assert.equal(s('abcdefghij12'), 3);
  assert.equal(s('Correct-Horse-Battery'), 4);
  assert.equal(s('long.name@company.ru', 'long.name@company.ru'), 1);
  assert.equal(passwordStrength('', 'a@b.c').labelKey, 'password.strength.empty');
  assert.equal(passwordStrength('Correct-Horse-Battery', 'a@b.c').labelKey, 'password.strength.strong');
});

test('submit is enabled only when both are valid', () => {
  assert.equal(canSubmitRegistration('a@b.co', 'a'.repeat(12)), true);
  assert.equal(canSubmitRegistration('a@b', 'a'.repeat(12)), false);
  assert.equal(canSubmitRegistration('a@b.co', 'short'), false);
});
