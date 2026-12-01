import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RESERVED_SLUGS, canRemoveEnvironment, isProductionEnvironment, slugify, suggestEnvironmentKey, suggestSlug,
  validateEnvironmentKey, validateEnvironmentName, validateEnvironmentSet, validateSlug,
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

test('slugify: sharp s, ligatures, fullwidth forms, dotted capital I', () => {
  assert.equal(slugify('Straße'), 'strasse');
  assert.equal(slugify('STRAẞE'), 'strasse');
  assert.equal(slugify('ﬁsh ＡＢＣ'), 'fish-abc');
  assert.equal(slugify('İstanbul'), 'istanbul');
  assert.equal(slugify('Ærø'), 'aero');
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

test('reserved names include the real API segments and can be replaced', () => {
  for (const seg of ['orgs', 'incidents', 'environments', 'status-pages', 'heartbeat', 'invites']) {
    assert.deepEqual(validateSlug(seg), { ok: false, error: 'slug_reserved' }, seg);
  }
  assert.equal(Object.isFrozen(DEFAULT_RESERVED_SLUGS), true);
  assert.deepEqual(validateSlug('orgs', ['other']), { ok: true });
  assert.deepEqual(validateSlug('other', ['other']), { ok: false, error: 'slug_reserved' });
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

test('suggestSlug never throws: more than 10000 taken, unusable candidates', () => {
  const taken = new Set<string>(['acme']);
  for (let n = 2; n <= 10_005; n++) taken.add(`acme-${n}`);
  assert.equal(suggestSlug('acme', taken, 'company'), 'acme-10006');
  // An invalid candidate and an invalid fallback end in the last resort.
  assert.equal(suggestSlug('Bad Name', new Set(), 'Also Bad'), 'workspace');
  assert.equal(suggestSlug('', new Set(['workspace']), ''), 'workspace-2');
  // A list that blocks every name still gives a unique result.
  const everything = ['workspace', 'workspace-2', 'workspace-3'];
  assert.equal(validateSlug(suggestSlug('a', new Set(), 'b', everything)).ok, true);
});

test('environment name: required, bounded, unique ignoring case', () => {
  assert.deepEqual(validateEnvironmentName('staging', ['production']), { ok: true });
  assert.deepEqual(validateEnvironmentName('   ', []), { ok: false, error: 'env_name_empty' });
  assert.deepEqual(validateEnvironmentName('x'.repeat(41), []), { ok: false, error: 'env_name_too_long' });
  assert.deepEqual(validateEnvironmentName(' Production ', ['production']), { ok: false, error: 'env_name_taken' });
});

test('environment name: hidden characters are refused, comparison is NFC', () => {
  for (const bad of ['stag​ing', 'stag‮ing', 'stag\u0000ing', 'stag\ting', '﻿staging', 'a b']) {
    assert.deepEqual(validateEnvironmentName(bad, []), { ok: false, error: 'env_name_invalid_chars' }, JSON.stringify(bad));
  }
  // "é" written as e + combining accent equals the precomposed "é".
  assert.deepEqual(validateEnvironmentName('café', ['café']), { ok: false, error: 'env_name_taken' });
  assert.deepEqual(validateEnvironmentName('café', ['café']), { ok: false, error: 'env_name_taken' });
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

test('production is mandatory, recognised by key only, and cannot be removed', () => {
  assert.deepEqual(validateEnvironmentSet([{ name: 'production', key: 'prod' }, { name: 'staging', key: 'stage' }]), []);
  assert.deepEqual(validateEnvironmentSet([{ name: 'staging', key: 'stage' }]), [{ code: 'production_required' }]);
  assert.deepEqual(validateEnvironmentSet([]), [{ code: 'production_required' }]);
  // A name "production" on another key does not make production.
  assert.deepEqual(validateEnvironmentSet([{ name: 'production', key: 'live' }]), [{ code: 'production_required' }]);
  assert.deepEqual(validateEnvironmentSet([{ name: 'Production', key: 'a' }, { name: 'production', key: 'prod' }]), [
    { code: 'env_key', index: 0, error: 'env_key_too_short' },
    { code: 'env_name', index: 1, error: 'env_name_taken' },
  ]);
  assert.equal(isProductionEnvironment({ name: 'Live', key: 'prod' }), true);
  assert.equal(canRemoveEnvironment({ name: 'Live', key: 'prod' }), false);
  assert.equal(canRemoveEnvironment({ name: 'production', key: 'prod' }), false);
  assert.equal(canRemoveEnvironment({ name: 'production', key: 'live' }), true);
  assert.equal(canRemoveEnvironment({ name: 'staging', key: 'stage' }), true);
});

test('validateEnvironmentSet is linear for many environments', () => {
  const envs = Array.from({ length: 20_000 }, (_, i) => ({ name: `env ${i}`, key: `k${i}` }));
  const started = performance.now();
  const errors = validateEnvironmentSet(envs);
  assert.ok(errors.some((e) => e.code === 'production_required'));
  assert.ok(performance.now() - started < 1500);
});

test('suggestEnvironmentKey', () => {
  assert.equal(suggestEnvironmentKey('Development'), 'development');
  assert.equal(suggestEnvironmentKey('Pre Production Env X'), 'pre-production-e');
  assert.equal(suggestEnvironmentKey('1'), '');
  assert.equal(suggestEnvironmentKey('тест'), '');
});
