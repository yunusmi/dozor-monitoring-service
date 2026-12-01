import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canRemoveEnvironment, isProductionEnvironment, slugify, suggestEnvironmentKey, suggestSlug, validateEnvironmentKey,
  validateEnvironmentName, validateEnvironmentSet, validateSlug,
} from './index.ts';

test('slugify: Latin, hyphens, transliteration', () => {
  assert.equal(slugify('PadelApp'), 'padelapp');
  assert.equal(slugify('  Acme & Sons, Inc.  '), 'acme-sons-inc');
  assert.equal(slugify('Моя Компания'), 'moya-kompaniya');
  assert.equal(slugify('Щётка, ёлка: Южный'), 'shchetka-elka-yuzhnyy');
  assert.equal(slugify('Café Zoë'), 'cafe-zoe');
  assert.equal(slugify('!!!'), '');
  assert.equal(slugify('日本語'), '');
});

test('slugify cuts to the maximum length without a trailing hyphen', () => {
  const s = slugify(`${'a'.repeat(39)} bbb`);
  assert.equal(s.length, 39);
  assert.ok(!s.endsWith('-'));
});

test('validateSlug', () => {
  assert.deepEqual(validateSlug('padelapp'), { ok: true });
  assert.deepEqual(validateSlug('ab'), { ok: false, error: 'slug_too_short' });
  assert.deepEqual(validateSlug('a'.repeat(41)), { ok: false, error: 'slug_too_long' });
  for (const bad of ['-abc', 'abc-', 'a--b', 'ABC', 'a_b', 'a b', 'абв']) {
    assert.deepEqual(validateSlug(bad), { ok: false, error: 'slug_invalid_chars' }, bad);
  }
  for (const r of ['api', 'ws', 'hb', 'agent', 'status', 'admin']) {
    assert.deepEqual(validateSlug(r), { ok: false, error: 'slug_reserved' }, r);
  }
});

test('suggestSlug: free, taken, reserved, fallback, length', () => {
  assert.equal(suggestSlug('acme', new Set(), 'company'), 'acme');
  assert.equal(suggestSlug('acme', new Set(['acme']), 'company'), 'acme-2');
  assert.equal(suggestSlug('acme', new Set(['acme', 'acme-2', 'acme-3']), 'company'), 'acme-4');
  assert.equal(suggestSlug('admin', new Set(), 'company'), 'admin-2');
  assert.equal(suggestSlug('', new Set(), 'company'), 'company');
  assert.equal(suggestSlug('ab', new Set(), 'company'), 'ab-2');
  const long = 'a'.repeat(40);
  const s = suggestSlug(long, new Set([long]), 'company');
  assert.equal(validateSlug(s).ok, true);
  assert.equal(s.length, 40);
});

test('environment name: required, bounded, unique ignoring case', () => {
  assert.deepEqual(validateEnvironmentName('staging', ['production']), { ok: true });
  assert.deepEqual(validateEnvironmentName('   ', []), { ok: false, error: 'env_name_empty' });
  assert.deepEqual(validateEnvironmentName('x'.repeat(41), []), { ok: false, error: 'env_name_too_long' });
  assert.deepEqual(validateEnvironmentName(' Production ', ['production']), { ok: false, error: 'env_name_taken' });
});

test('environment key', () => {
  assert.deepEqual(validateEnvironmentKey('prod', ['dev']), { ok: true });
  assert.deepEqual(validateEnvironmentKey('p', []), { ok: false, error: 'env_key_too_short' });
  assert.deepEqual(validateEnvironmentKey('a'.repeat(17), []), { ok: false, error: 'env_key_too_long' });
  for (const bad of ['Prod', '1ab', 'a_b', 'a--b', 'ab-', 'a b']) {
    assert.deepEqual(validateEnvironmentKey(bad, []), { ok: false, error: 'env_key_invalid' }, bad);
  }
  assert.deepEqual(validateEnvironmentKey('dev', ['dev']), { ok: false, error: 'env_key_taken' });
});

test('production is mandatory and cannot be removed', () => {
  assert.deepEqual(validateEnvironmentSet([{ name: 'production', key: 'prod' }, { name: 'staging', key: 'stage' }]), []);
  assert.deepEqual(validateEnvironmentSet([{ name: 'staging', key: 'stage' }]), [{ code: 'production_required' }]);
  assert.deepEqual(validateEnvironmentSet([]), [{ code: 'production_required' }]);
  assert.deepEqual(validateEnvironmentSet([{ name: 'Production', key: 'a' }, { name: 'production', key: 'prod' }]), [
    { code: 'env_key', index: 0, error: 'env_key_too_short' },
    { code: 'env_name', index: 1, error: 'env_name_taken' },
  ]);
  assert.equal(isProductionEnvironment({ name: 'Live', key: 'prod' }), true);
  assert.equal(canRemoveEnvironment({ name: 'production', key: 'prod' }), false);
  assert.equal(canRemoveEnvironment({ name: 'staging', key: 'stage' }), true);
});

test('suggestEnvironmentKey', () => {
  assert.equal(suggestEnvironmentKey('Development'), 'development');
  assert.equal(suggestEnvironmentKey('Pre Production Env X'), 'pre-production-e');
  assert.equal(suggestEnvironmentKey('1'), '');
  assert.equal(suggestEnvironmentKey('тест'), '');
});
