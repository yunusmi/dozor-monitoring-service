import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RESERVED_SLUGS, canRemoveEnvironment, isProductionEnvironment, slugify, suggestEnvironmentKey, suggestSlug,
  validateEnvironmentKey, validateEnvironmentName, validateEnvironmentSet, validateSlug,
} from './index.ts';

test('slugify: Latin, hyphens, transliteration', () => {
  assert.equal(slugify('CompanyApp'), 'companyapp');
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
  assert.deepEqual(validateSlug('companyapp'), { ok: true });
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
  for (const bad of ['stag\u200bing', 'stag\u202eing', 'stag\u0000ing', 'stag\ting', '\ufeffstaging', 'a\u2028b']) {
    assert.deepEqual(validateEnvironmentName(bad, []), { ok: false, error: 'env_name_invalid_chars' }, JSON.stringify(bad));
  }
  // "é" written as e + combining accent equals the precomposed "é".
  assert.deepEqual(validateEnvironmentName('cafe\u0301', ['café']), { ok: false, error: 'env_name_taken' });
  assert.deepEqual(validateEnvironmentName('café', ['cafe\u0301']), { ok: false, error: 'env_name_taken' });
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

test('validateEnvironmentSet reads every environment a bounded number of times', () => {
  let reads = 0;
  const n = 300;
  const envs = Array.from({ length: n }, (_, i) => ({
    get name() { reads++; return `env ${i}`; },
    get key() { reads++; return `k${i}`; },
  }));
  assert.ok(validateEnvironmentSet(envs).some((e) => e.code === 'production_required'));
  assert.ok(reads <= 10 * n, `${reads} reads of ${n} environments`);
});

test('suggestEnvironmentKey', () => {
  assert.equal(suggestEnvironmentKey('Development'), 'development');
  assert.equal(suggestEnvironmentKey('Pre Production Env X'), 'pre-production-e');
  assert.equal(suggestEnvironmentKey('1'), '');
  assert.equal(suggestEnvironmentKey('тест'), '');
});

const cp = (n: number): string => String.fromCodePoint(n);

test('prod and production are the same environment: a company has one of them', () => {
  assert.deepEqual(validateEnvironmentKey('production', ['prod', 'dev']), { ok: false, error: 'env_key_production_exists' });
  assert.deepEqual(validateEnvironmentKey('prod', ['production']), { ok: false, error: 'env_key_production_exists' });
  assert.deepEqual(validateEnvironmentKey('prod', ['prod']), { ok: false, error: 'env_key_taken' });
  assert.deepEqual(validateEnvironmentKey('prod', ['preprod', 'prod-eu']), { ok: true });
  assert.deepEqual(validateEnvironmentKey('prod-eu', ['prod']), { ok: true });
  const set = [{ name: 'a', key: 'prod' }, { name: 'b', key: 'dev' }, { name: 'c', key: 'production' }];
  assert.deepEqual(validateEnvironmentSet(set), [{ code: 'env_key', index: 2, error: 'env_key_production_exists' }]);
  assert.deepEqual(validateEnvironmentSet([{ name: 'a', key: 'production' }]), []);
  assert.equal(canRemoveEnvironment({ name: 'a', key: 'production' }), false);
});

// The endpoints of API.md, copied by hand: the specification is not in git. `/heartbeat` also answers as /hb (BUSINESS_LOGIC 3).
const API_PATHS = `
  /auth/signup /auth/verify-email /auth/login /auth/mfa /auth/password/forgot /auth/password/reset /auth/oauth/{provider}/callback
  /me /me/sessions /me/sessions/{id} /me/mfa/setup /me/mfa/enable /me/devices /me/pairing-code /me/notification-rules
  /orgs /orgs/{org} /orgs/{org}/members /orgs/{org}/members/{user} /orgs/{org}/invites /invites/{token}/accept
  /orgs/{org}/api-tokens /orgs/{org}/audit /orgs/{org}/export
  /environments /environments/{id}/copy /services /services/{id} /services/{id}/envs/{env} /services/{id}/deps /services/graph
  /services/{id}/checks /checks/{id} /checks/test /checks/{id}/results /secrets /agents /agents/{id}
  /heartbeat/{token} /heartbeat/{token}/start /heartbeat/{token}/finish /heartbeat/{token}/fail /hb/{token}
  /incidents /incidents/{id} /incidents/{id}/ack /incidents/{id}/escalate /incidents/{id}/snooze /incidents/{id}/notes
  /incidents/{id}/resolve /incidents/{id}/status-page /incidents/{id}/postmortem /incidents/{id}/postmortem/draft
  /analytics /maintenance
  /schedules /schedules/{id}/timeline /schedules/{id}/overrides /schedules/{id}/swap-requests /swap-requests/{id}/accept
  /escalation-policies /escalation-policies/{id}/simulate /alert-rules /channels /channels/{id}/test /routes
  /templates/{event}/{channel} /digest /slos /slos/{id}/budget /deploys /status-pages /status-pages/{id}/verify-domain
  /imports/{source} /imports/{source}/apply
  /public/v1/{page}/status /public/v1/{page}/components /public/v1/{page}/incidents /public/v1/{page}/badge.svg /public/v1/{page}/subscribe
  /ws /agent /api/v1
`;

test('every first path segment of API.md is reserved', () => {
  const segments = [...new Set(API_PATHS.trim().split(/ +|\n +/).map((p) => p.split('/')[1] ?? ''))].sort();
  assert.deepEqual(segments, [
    'agent', 'agents', 'alert-rules', 'analytics', 'api', 'auth', 'channels', 'checks', 'deploys', 'digest', 'environments',
    'escalation-policies', 'hb', 'heartbeat', 'imports', 'incidents', 'invites', 'maintenance', 'me', 'orgs', 'public', 'routes',
    'schedules', 'secrets', 'services', 'slos', 'status-pages', 'swap-requests', 'templates', 'ws',
  ]);
  for (const s of segments) assert.deepEqual(validateSlug(s), { ok: false, error: 'slug_reserved' }, s);
});

test('pages of the panel and the site are reserved; the list has no duplicates and no names that could not be slugs', () => {
  for (const s of ['settings', 'signin', 'signup', 'sign-in', 'sign-up', 'signout', 'sign-out', 'login', 'logout', 'register', 'account', 'onboarding', 'dashboard']) {
    assert.deepEqual(validateSlug(s), { ok: false, error: 'slug_reserved' }, s);
  }
  assert.equal(new Set(DEFAULT_RESERVED_SLUGS).size, DEFAULT_RESERVED_SLUGS.length);
  for (const s of DEFAULT_RESERVED_SLUGS) assert.match(s, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  // A company name that contains a reserved word is fine.
  for (const s of ['channels-ru', 'my-settings', 'companyapp']) assert.deepEqual(validateSlug(s), { ok: true }, s);
});

test('N6: one rule for invisible characters and separators in environment names', () => {
  for (const c of [0xa0, 0x2028, 0x2029, 0x3000, 0x2003, 0x202f, 0x1680, 0xad, 0x200b, 0xfeff, 0xfe0f, 0x034f, 0x115f, 0x3164, 0x2800, 0x09, 0x0a, 0x7f, 0x85, 0xd800, 0xe0020]) {
    for (const name of [`${cp(c)}staging`, `staging${cp(c)}`, `sta${cp(c)}ging`, cp(c)]) {
      assert.deepEqual(validateEnvironmentName(name, []), { ok: false, error: 'env_name_invalid_chars' }, c.toString(16));
    }
  }
  assert.deepEqual(validateEnvironmentName(' pre prod ', []), { ok: true });
  assert.deepEqual(validateEnvironmentName(`cafe${cp(0x301)}`, []), { ok: true });
});

test('zero-width characters do not split a word when a name becomes a slug or a key', () => {
  assert.equal(slugify(`Ac${cp(0xad)}me${cp(0x200b)}`), 'acme');
  assert.equal(slugify(`Ac${cp(0xa0)}me${cp(0x3000)}x`), 'ac-me-x');
  assert.equal(suggestEnvironmentKey(`sta${cp(0x200b)}ging`), 'staging');
});

test('limits of names and keys are inclusive', () => {
  assert.deepEqual(validateEnvironmentName('x'.repeat(40), []), { ok: true });
  assert.deepEqual(validateEnvironmentKey('a'.repeat(16), []), { ok: true });
  assert.deepEqual(validateEnvironmentKey('ab', []), { ok: true });
});

test('slugify drops every combining mark of the Latin range', () => {
  for (const mark of [0x300, 0x301, 0x302, 0x308, 0x336, 0x36f]) assert.equal(slugify(`bx${cp(mark)}b`), 'bxb', mark.toString(16));
});

test('environment names may have emoji; with or without the invisible parts it is the same name', () => {
  const vs = cp(0xfe0f);
  const zwj = cp(0x200d);
  const gear = cp(0x2699);
  const family = [0x1f468, 0x1f469].map(cp);
  for (const name of [`${gear}${vs} staging`, `${cp(0x1f680)}`, family.join(zwj), `dev ${cp(0x1f44b)}${cp(0x1f3fd)}`]) {
    assert.deepEqual(validateEnvironmentName(name, []), { ok: true }, name);
  }
  const taken = { ok: false, error: 'env_name_taken' };
  assert.deepEqual(validateEnvironmentName(`${gear} staging`, [`${gear}${vs} Staging`]), taken);
  assert.deepEqual(validateEnvironmentName(`${gear}${vs} staging`, [`${gear} staging`]), taken);
  assert.deepEqual(validateEnvironmentName(family.join(zwj), [family.join('')]), taken);
  assert.deepEqual(validateEnvironmentSet([{ name: `${gear}${vs}`, key: 'prod' }, { name: gear, key: 'dev' }]), [{ code: 'env_name', index: 1, error: 'env_name_taken' }]);
  // An old name stored with an invisible character still blocks its visible twin.
  assert.deepEqual(validateEnvironmentName('staging', [`sta${cp(0x200b)}ging`]), taken);
  assert.deepEqual(validateEnvironmentName(`caf${cp(0xe9)}`, [`cafe${cp(0x200b)}${cp(0x301)}`]), taken);
  assert.deepEqual(validateEnvironmentName(`staging${cp(0x1fffd)}`, []), { ok: false, error: 'env_name_invalid_chars' });
  assert.deepEqual(validateEnvironmentName(`staging${vs}`, []), { ok: false, error: 'env_name_invalid_chars' });
});
