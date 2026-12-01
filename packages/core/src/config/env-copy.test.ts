import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planEnvironmentCopy, resolveCopyFlags, rewriteBaseUrl, validateRewriteRule } from './index.ts';

const RULE = { from: '{service}.padelapp.club', to: 'stage.{service}.padelapp.club' };

function rewrite(url: string, rule = RULE) {
  const r = rewriteBaseUrl(url, rule);
  assert.ok(r.ok);
  return r.result;
}

test('rewrites the host and keeps scheme, port, path and query', () => {
  const r = rewrite('https://gateway.padelapp.club:8443/push-api/v1?x=1&y=2#top');
  assert.equal(r.matched, true);
  assert.equal(r.status, 'rewritten');
  assert.equal(r.service, 'gateway');
  assert.equal(r.url, 'https://stage.gateway.padelapp.club:8443/push-api/v1?x=1&y=2#top');
});

test('keeps an address without a path as typed (no added slash)', () => {
  assert.equal(rewrite('https://gateway.padelapp.club').url, 'https://stage.gateway.padelapp.club');
});

test('host match is case-insensitive', () => {
  const r = rewrite('HTTPS://Gateway.PadelApp.Club/Path');
  assert.equal(r.matched, true);
  assert.equal(r.url, 'HTTPS://stage.gateway.padelapp.club/Path');
});

test('keeps credentials in the address', () => {
  assert.equal(rewrite('https://u:p@api.padelapp.club/x').url, 'https://u:p@stage.api.padelapp.club/x');
});

test('not matched addresses are copied as is and flagged', () => {
  for (const url of ['https://other.example.com/a', 'https://a.b.padelapp.club/', 'https://padelapp.club/', 'https://x.padelapp.club.evil.com/']) {
    const r = rewrite(url);
    assert.equal(r.matched, false, url);
    assert.equal(r.status, 'unmatched');
    assert.equal(r.url, url);
  }
});

test('{service} matches only [a-z0-9-]+', () => {
  assert.equal(rewrite('https://my-svc2.padelapp.club').matched, true);
  assert.equal(rewrite('https://my_svc.padelapp.club').matched, false);
  assert.equal(rewrite('https://.padelapp.club').matched, false);
});

test('invalid or non-http addresses are reported, not thrown', () => {
  assert.equal(rewrite('not a url').status, 'invalid_url');
  assert.equal(rewrite('ftp://a.padelapp.club').status, 'invalid_url');
  assert.equal(rewrite('not a url').url, 'not a url');
});

test('user input is never treated as regex syntax', () => {
  const evil = { from: '(a+)+.{service}.example.com', to: 'x.{service}.example.com' };
  assert.equal(validateRewriteRule(evil), 'rewrite_from_invalid');
  const dots = { from: '{service}.padelapp.club', to: 'a.b' };
  // A literal dot in the template is a dot, not "any character".
  assert.equal(rewrite('https://gateway-padelapp-club', dots).matched, false);
  assert.equal(rewrite('https://gatewayxpadelappxclub', dots).matched, false);
});

test('a very long host does not hang (no backtracking)', () => {
  const host = `${'a'.repeat(200_000)}-`;
  const started = performance.now();
  const r = rewrite(`https://${host}.padelapp.clubx/`);
  assert.equal(r.matched, false);
  assert.ok(performance.now() - started < 1000);
});

test('a literal from host matches exactly', () => {
  const rule = { from: 'gateway.padelapp.club', to: 'gateway.stage.padelapp.club' };
  assert.equal(rewrite('https://GATEWAY.padelapp.club/a', rule).url, 'https://gateway.stage.padelapp.club/a');
  assert.equal(rewrite('https://x.gateway.padelapp.club/a', rule).matched, false);
});

test('rule validation', () => {
  assert.equal(validateRewriteRule({ from: '', to: 'a.b' }), 'rewrite_from_empty');
  assert.equal(validateRewriteRule({ from: 'a.b', to: ' ' }), 'rewrite_to_empty');
  assert.equal(validateRewriteRule({ from: '{service}.{service}.b', to: 'a.b' }), 'rewrite_from_multiple_placeholders');
  assert.equal(validateRewriteRule({ from: 'a.b/c', to: 'a.b' }), 'rewrite_from_invalid');
  assert.equal(validateRewriteRule({ from: 'a.b:80', to: 'a.b' }), 'rewrite_from_invalid');
  assert.equal(validateRewriteRule({ from: 'a.b', to: 'https://a.b' }), 'rewrite_to_invalid');
  assert.equal(validateRewriteRule({ from: 'a.b', to: '{service}.b' }), 'rewrite_to_placeholder_without_source');
  assert.equal(validateRewriteRule(RULE), null);
  assert.deepEqual(rewriteBaseUrl('https://a.b', { from: '', to: 'x' }), { ok: false, error: 'rewrite_from_empty' });
});

test('copy flags default: checks yes, rules yes, secrets no, on-call no', () => {
  assert.deepEqual(resolveCopyFlags(undefined), { checks: true, rules: true, secrets: false, oncall: false });
  assert.deepEqual(resolveCopyFlags({ secrets: true, checks: false }), { checks: false, rules: true, secrets: true, oncall: false });
});

const services = [
  { serviceId: '1', serviceName: 'gateway', baseUrl: 'https://gateway.padelapp.club/push-api' },
  { serviceId: '2', serviceName: 'db', baseUrl: 'https://db.internal.example' },
  { serviceId: '3', serviceName: 'cron', baseUrl: null },
];

test('plan and dry_run preview with matched flags and summary', () => {
  const plan = planEnvironmentCopy({
    name: 'staging',
    key: 'stage',
    existingEnvironments: [{ name: 'production', key: 'prod' }],
    rewrite: RULE,
    services,
  });
  assert.equal(plan.valid, true);
  assert.deepEqual(plan.flags, { checks: true, rules: true, secrets: false, oncall: false });
  assert.deepEqual(plan.items.map((i) => [i.serviceId, i.to, i.matched, i.needsManualEdit, i.status]), [
    ['1', 'https://stage.gateway.padelapp.club/push-api', true, false, 'rewritten'],
    ['2', 'https://db.internal.example', false, true, 'unmatched'],
    ['3', null, false, false, 'no_url'],
  ]);
  assert.deepEqual(plan.summary, { total: 3, matched: 1, needsManualEdit: 1, withoutUrl: 1 });
});

test('plan is invalid for a taken name or key and a broken rule', () => {
  const plan = planEnvironmentCopy({
    name: 'Production',
    key: 'prod',
    existingEnvironments: [{ name: 'production', key: 'prod' }],
    rewrite: { from: '', to: 'a.b' },
    services,
  });
  assert.equal(plan.valid, false);
  assert.deepEqual(plan.errors, [
    { field: 'name', code: 'env_name_taken' },
    { field: 'key', code: 'env_key_taken' },
    { field: 'rewrite', code: 'rewrite_from_empty' },
  ]);
  assert.equal(plan.summary.matched, 0);
});
