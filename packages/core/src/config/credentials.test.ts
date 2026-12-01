import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canSubmitRegistration, isValidEmail, passwordLength, passwordStrength, validatePassword } from './index.ts';

test('email mask from README', () => {
  for (const ok of ['a@b.co', 'you@company.ru', ' a@b.c ', 'a.b+c@d.e.f']) assert.equal(isValidEmail(ok), true, ok);
  for (const bad of ['', 'a', 'a@b', 'a@b.', '@b.c', 'a b@c.d', 'a@@b.c', 'a@b@c.d']) assert.equal(isValidEmail(bad), false, bad);
  assert.equal(isValidEmail(`${'a'.repeat(250)}@b.cc`), false);
});

test('a long malicious email is rejected quickly', () => {
  const started = performance.now();
  assert.equal(isValidEmail(`a@${'.'.repeat(100_000)}`), false);
  assert.ok(performance.now() - started < 1000);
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
