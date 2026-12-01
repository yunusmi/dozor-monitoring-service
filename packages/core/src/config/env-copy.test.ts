import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planEnvironmentCopy, resolveCopyFlags, rewriteBaseUrl, validateRewriteRule } from './index.ts';
import type { RewriteRule } from './index.ts';

const RULE = { from: '{service}.padelapp.club', to: 'stage.{service}.padelapp.club' };
const HTTPS_ONLY = { allowHttp: false };

function rewrite(url: string, rule: RewriteRule = RULE, options = HTTPS_ONLY) {
  const r = rewriteBaseUrl(url, rule, options);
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

test('credentials stay in the address and are flagged', () => {
  const r = rewrite('https://u:p@api.padelapp.club/x');
  assert.equal(r.url, 'https://u:p@stage.api.padelapp.club/x');
  assert.deepEqual(r.problems, ['base_url_has_credentials']);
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
  assert.equal(rewrite(`https://a.padelapp.club/${'x'.repeat(3000)}`).status, 'invalid_url');
});

test('I5: addresses the URL parser would "repair" are not rewritten', () => {
  for (const url of [
    'https:\\\\a.padelapp.club/x', // backslashes
    'https:/a.padelapp.club/x', // one slash
    'https:a.padelapp.club/x', // no slashes
    'https://a.padelapp.club\\@evil.example/x', // backslash before @: another host for the parser
    'https://a.padelapp.club/x\ty', // control character
    'https://a.padelapp.club/x y', // space
    'https://a.padelapp.club​/x', // invisible character
  ]) {
    const r = rewrite(url);
    assert.equal(r.matched, false, JSON.stringify(url));
    assert.equal(r.url, url);
  }
});

test('I5: userinfo that looks like a host cannot redirect the rewrite', () => {
  const r = rewrite('https://a.padelapp.club@evil.example/x');
  assert.equal(r.matched, false);
  const r2 = rewrite('https://evil.example@a.padelapp.club/x');
  assert.equal(r2.url, 'https://evil.example@stage.a.padelapp.club/x');
});

test('I6: the result is validated like a base URL', () => {
  const rule = { from: '{service}.padelapp.club', to: '{service}.stage.padelapp.club' };
  assert.deepEqual(rewrite('http://a.padelapp.club/x', rule).problems, ['base_url_https_required']);
  assert.deepEqual(rewrite('http://a.padelapp.club/x', rule, { allowHttp: true }).problems, []);
  assert.deepEqual(rewrite('https://a.padelapp.club:0/x', rule).problems, ['base_url_invalid_port']);
  assert.deepEqual(rewrite('https://10.0.0.1/x', rule).problems, ['base_url_ip_literal']);
  assert.deepEqual(rewrite('https://[::1]/x', rule).matched, false);
  assert.deepEqual(rewrite('https://a.padelapp.club/x', rule).problems, []);
});

test('I6: a rule that maps to the same host or to one host for all services is refused', () => {
  assert.equal(validateRewriteRule({ from: '{service}.a.b', to: '{service}.a.b' }), 'rewrite_to_equals_from');
  assert.equal(validateRewriteRule({ from: 'A.B', to: 'a.b' }), 'rewrite_to_equals_from');
  assert.equal(validateRewriteRule({ from: '{service}.a.b', to: 'fixed.a.b' }), 'rewrite_to_without_placeholder');
});

test('user input is never treated as regex syntax', () => {
  const evil = { from: '(a+)+.{service}.example.com', to: 'x.{service}.example.com' };
  assert.equal(validateRewriteRule(evil), 'rewrite_from_invalid');
  assert.equal(validateRewriteRule({ from: '{service}.a.b', to: '.*.{service}' }), 'rewrite_to_invalid');
  const lit = { from: 'gateway.padelapp.club', to: 'gateway.stage.padelapp.club' };
  // A literal dot in the template is a dot, not "any character".
  assert.equal(rewrite('https://gateway-padelapp-club', lit).matched, false);
  assert.equal(rewrite('https://gatewayxpadelappxclub', lit).matched, false);
});

test('a long host that reaches the match is rejected without a hang', () => {
  // 250 characters keep the host inside the limits, so the check itself runs (status unmatched, not invalid_url).
  const host = `${'a'.repeat(100)}-${'b'.repeat(130)}`;
  const started = performance.now();
  const r = rewrite(`https://${host}.padelapp.clubx/`);
  assert.equal(r.status, 'unmatched');
  assert.ok(performance.now() - started < 500);
  // Just inside the template: this one is matched.
  assert.equal(rewrite(`https://${host}.padelapp.club/`).status, 'rewritten');
});

test('hosts longer than the DNS limit are not matched', () => {
  const r = rewrite(`https://${'a'.repeat(250)}.padelapp.club/`);
  assert.equal(r.matched, false);
});

test('a literal from host matches exactly', () => {
  const rule = { from: 'gateway.padelapp.club', to: 'gateway.stage.padelapp.club' };
  assert.equal(rewrite('https://GATEWAY.padelapp.club/a', rule).url, 'https://gateway.stage.padelapp.club/a');
  assert.equal(rewrite('https://x.gateway.padelapp.club/a', rule).matched, false);
});

test('a trailing dot in an address is not matched', () => {
  assert.equal(rewrite('https://a.padelapp.club./x').matched, false);
});

test('templates: trailing dot, star, port, path, IPv6 brackets are refused', () => {
  for (const bad of ['{service}.a.b.', '*.a.b', '{service}.a.b:443', 'a.b/path', '[::1]', '{service}.a b', '{service}..a.b', '.a.b', '{service}.a.b?x']) {
    assert.equal(validateRewriteRule({ from: bad, to: 'x.{service}.a.b' }), 'rewrite_from_invalid', bad);
    assert.equal(validateRewriteRule({ from: '{service}.a.b', to: bad.replace('.b', '.c') }), 'rewrite_to_invalid', bad);
  }
});

test('templates are bounded', () => {
  assert.equal(validateRewriteRule({ from: `${'a'.repeat(300)}.{service}`, to: 'x.{service}.b' }), 'rewrite_from_invalid');
  assert.equal(validateRewriteRule({ from: '{service}.a.b', to: `${'a'.repeat(300)}.{service}` }), 'rewrite_to_invalid');
});

test('IDN templates are converted to punycode and match the parsed host', () => {
  const rule = { from: '{service}.пример.рф', to: '{service}.стейдж.пример.рф' };
  assert.equal(validateRewriteRule(rule), null);
  const r = rewrite('https://api.xn--e1afmkfd.xn--p1ai/x', rule);
  assert.equal(r.matched, true);
  assert.equal(r.url, 'https://api.xn--d1abek2bg.xn--e1afmkfd.xn--p1ai/x');
  const r2 = rewrite('https://api.пример.рф/x', rule);
  assert.equal(r2.matched, true);
  // The placeholder cannot share a label with non-ASCII letters.
  assert.equal(validateRewriteRule({ from: 'ф{service}.a.b', to: 'x{service}.a.b' }), 'rewrite_from_invalid');
});

test('rule validation', () => {
  assert.equal(validateRewriteRule({ from: '', to: 'a.b' }), 'rewrite_from_empty');
  assert.equal(validateRewriteRule({ from: 'a.b', to: ' ' }), 'rewrite_to_empty');
  assert.equal(validateRewriteRule({ from: '{service}.{service}.b', to: 'a.b' }), 'rewrite_from_multiple_placeholders');
  assert.equal(validateRewriteRule({ from: 'a.b/c', to: 'a.c' }), 'rewrite_from_invalid');
  assert.equal(validateRewriteRule({ from: 'a.b:80', to: 'a.c' }), 'rewrite_from_invalid');
  assert.equal(validateRewriteRule({ from: 'a.b', to: 'https://a.c' }), 'rewrite_to_invalid');
  assert.equal(validateRewriteRule({ from: 'a.b', to: '{service}.b' }), 'rewrite_to_placeholder_without_source');
  assert.equal(validateRewriteRule(RULE), null);
  assert.deepEqual(rewriteBaseUrl('https://a.b', { from: '', to: 'x' }, HTTPS_ONLY), { ok: false, error: 'rewrite_from_empty' });
});

test('copy flags default: checks yes, rules yes, secrets no, on-call no', () => {
  assert.deepEqual(resolveCopyFlags(undefined), { flags: { checks: true, rules: true, secrets: false, oncall: false }, invalid: [] });
  assert.deepEqual(resolveCopyFlags({ secrets: true, checks: false }).flags, { checks: false, rules: true, secrets: true, oncall: false });
});

test('copy flags are strict: only booleans, only known keys', () => {
  assert.deepEqual(resolveCopyFlags({ secrets: 'false', oncall: 0, checks: null }).invalid, ['checks', 'secrets', 'oncall']);
  assert.deepEqual(resolveCopyFlags({ secrets: 'false' }).flags.secrets, false);
  assert.deepEqual(resolveCopyFlags({ everything: true }).invalid, ['everything']);
  assert.deepEqual(resolveCopyFlags('yes').invalid, ['flags']);
  assert.deepEqual(resolveCopyFlags(['checks']).invalid, ['flags']);
  assert.deepEqual(resolveCopyFlags(null).invalid, ['flags']);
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
    allowHttp: false,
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

test('plan flags a rewritten address that would not pass as a base URL', () => {
  const plan = planEnvironmentCopy({
    name: 'staging',
    key: 'stage',
    existingEnvironments: [],
    rewrite: RULE,
    services: [{ serviceId: '1', serviceName: 'old', baseUrl: 'http://old.padelapp.club' }],
    allowHttp: false,
  });
  assert.equal(plan.items[0]?.matched, true);
  assert.deepEqual(plan.items[0]?.problems, ['base_url_https_required']);
  assert.equal(plan.items[0]?.needsManualEdit, true);
});

test('plan is invalid for a taken name or key, a broken rule and a bad flag', () => {
  const plan = planEnvironmentCopy({
    name: 'Production',
    key: 'prod',
    existingEnvironments: [{ name: 'production', key: 'prod' }],
    rewrite: { from: '', to: 'a.b' },
    flags: { secrets: 'yes' },
    services,
    allowHttp: false,
  });
  assert.equal(plan.valid, false);
  assert.deepEqual(plan.errors, [
    { field: 'name', code: 'env_name_taken' },
    { field: 'key', code: 'env_key_taken' },
    { field: 'rewrite', code: 'rewrite_from_empty' },
    { field: 'flags', code: 'copy_flag_invalid', key: 'secrets' },
  ]);
  assert.equal(plan.summary.matched, 0);
});
