import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planEnvironmentCopy, resolveCopyFlags, rewriteBaseUrl, validateRewriteRule as validateRule } from './index.ts';
import type { CopySourceService, RewriteOptions, RewriteRule } from './index.ts';

const RULE = { from: '{service}.padelapp.club', to: 'stage.{service}.padelapp.club' };
const HTTPS_ONLY: RewriteOptions = { via: 'cloud', allowUnderscoreHosts: false };
const cp = (n: number): string => String.fromCodePoint(n);

const validateRewriteRule = (rule: RewriteRule, options = HTTPS_ONLY) => validateRule(rule, options);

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
    'https://a.padelapp.club\u200b/x', // invisible character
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
  assert.deepEqual(rewrite('http://a.padelapp.club/x', rule, { via: 'agent', allowUnderscoreHosts: false }).problems, []);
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

test('a long host that reaches the match is decided', () => {
  // Labels at the DNS limit, a host close to the limit: the check itself runs (unmatched, not invalid_url).
  const service = 'a'.repeat(63);
  const tail = `${`${'b'.repeat(40)}.`.repeat(4)}club`;
  const rule = { from: `{service}.${tail}`, to: `{service}.x.${tail}` };
  assert.equal(rewrite(`https://${service}.${tail}/`, rule).status, 'rewritten');
  assert.equal(rewrite(`https://${service}.${tail}x/`, rule).status, 'unmatched');
  assert.equal(rewrite(`https://${'a-'.repeat(31)}.${tail}/`, rule).status, 'unmatched');
  // One character over the label limit, in the source or in the result: copied as is.
  assert.equal(rewrite(`https://${service}a.${tail}/`, rule).status, 'unmatched');
  const grows = { from: '{service}.padelapp.club', to: 'x{service}.padelapp.club' };
  assert.equal(rewrite(`https://${service}.padelapp.club/`, grows).status, 'unmatched');
  assert.equal(rewrite(`https://${service.slice(1)}.padelapp.club/`, grows).status, 'rewritten');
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

const services: CopySourceService[] = [
  { serviceId: '1', serviceName: 'gateway', baseUrl: 'https://gateway.padelapp.club/push-api', via: 'cloud' },
  { serviceId: '2', serviceName: 'db', baseUrl: 'https://db.internal.example', via: 'agent' },
  { serviceId: '3', serviceName: 'cron', baseUrl: null, via: 'cloud' },
];

test('plan and dry_run preview with matched flags and summary', () => {
  const plan = planEnvironmentCopy({
    name: 'staging',
    key: 'stage',
    existingEnvironments: [{ name: 'production', key: 'prod' }],
    rewrite: RULE,
    services,
    allowUnderscoreHosts: false,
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
    services: [{ serviceId: '1', serviceName: 'old', baseUrl: 'http://old.padelapp.club', via: 'cloud' }],
    allowUnderscoreHosts: false,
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
    allowUnderscoreHosts: false,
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

test('Q-39: an IP literal is flagged in the preview, also when the checks run through an agent', () => {
  for (const via of ['cloud', 'agent'] as const) {
    assert.deepEqual(rewrite('https://10.0.0.1/x', RULE, { ...HTTPS_ONLY, via }).problems, ['base_url_ip_literal'], via);
  }
  assert.deepEqual(rewrite('http://10.0.0.1/x', RULE, { ...HTTPS_ONLY, via: 'agent' }).problems, ['base_url_ip_literal']);
  for (const url of ['https://10.0.0.1/x', 'https://[::1]/x', 'https://127.1/x', 'https://8.8.8.8:8443']) {
    const r = rewrite(url);
    assert.equal(r.status, 'unmatched', url);
    assert.equal(r.url, url);
    assert.deepEqual(r.problems, ['base_url_ip_literal'], url);
  }
  assert.deepEqual(rewrite(' https://10.0.0.1/x ').problems, ['base_url_ip_literal']);
  assert.deepEqual(rewrite('http://10.0.0.1/x').problems, ['base_url_https_required', 'base_url_ip_literal']);
  // A rule may also build an IP address.
  const toIp = { from: 'a.{service}.example', to: '10.0.0.{service}' };
  assert.deepEqual(rewrite('https://a.7.example/x', toIp), {
    status: 'rewritten', matched: true, url: 'https://10.0.0.7/x', service: '7', problems: ['base_url_ip_literal'],
  });
  // `0x7` would be read as 7: the result would be another host than the one built.
  assert.equal(rewrite('https://a.0x7.example/x', toIp).status, 'unmatched');
  const plan = planEnvironmentCopy({
    name: 'staging', key: 'stage', existingEnvironments: [], rewrite: toIp,
    services: [{ serviceId: '1', serviceName: 'a', baseUrl: 'https://a.7.example', via: 'agent' }], allowUnderscoreHosts: false,
  });
  assert.equal(plan.items[0]?.needsManualEdit, true);
  assert.deepEqual(plan.items[0]?.problems, ['base_url_ip_literal']);
});

test('labels that start or end with a hyphen are neither matched nor built', () => {
  for (const host of ['-a', 'a-', '-', '--']) assert.equal(rewrite(`https://${host}.padelapp.club/`).status, 'unmatched', host);
  // The captured text is part of a well-formed label, the result would not be one.
  const cut = { from: 'x{service}.a.b', to: '{service}.c.d' };
  assert.equal(rewrite('https://x-y.a.b/', cut).status, 'unmatched');
  assert.equal(rewrite('https://xy.a.b/', cut).url, 'https://y.c.d/');
  const cutEnd = { from: '{service}x.a.b', to: '{service}.c.d' };
  assert.equal(rewrite('https://y-x.a.b/', cutEnd).status, 'unmatched');
  // And the other way round: a hyphen at the edge of the capture is fine inside a label.
  assert.equal(rewrite('https://x-y.a.b/', { from: 'x{service}.a.b', to: 'z{service}.a.b' }).url, 'https://z-y.a.b/');
  // A source host that is not well formed is not matched even when the result would be.
  assert.equal(rewrite('https://x-.a.b/', { from: 'x{service}.a.b', to: 'z{service}y.c.d' }).status, 'unmatched');
  for (const bad of ['-a.b', 'a-.b', 'a.-b', '-{service}.a.b', '{service}-.a.b', '-', 'a.b-']) {
    assert.equal(validateRewriteRule({ from: bad, to: 'x.{service}.a.b' }), 'rewrite_from_invalid', bad);
    assert.equal(validateRewriteRule({ from: '{service}.a.b', to: bad }), 'rewrite_to_invalid', bad);
  }
});

test('the captured text is never a piece of punycode', () => {
  // xn--e1afmkfd is the punycode of a Cyrillic name: cut apart or glued to other letters it is another name.
  assert.equal(rewrite('https://xn--e1afmkfd.padelapp.club/').status, 'unmatched');
  assert.equal(rewrite('https://xn--e1afmkfd.padelapp.club/', { from: '{service}.padelapp.club', to: 'stage-{service}.padelapp.club' }).status, 'unmatched');
  assert.equal(rewrite('https://xn--e1afmkfd.a.b/', { from: 'x{service}.a.b', to: 'y{service}.a.b' }).status, 'unmatched');
  assert.equal(rewrite('https://xn--e1afmkfd.a.b/', { from: '{service}e1afmkfd.a.b', to: '{service}z.a.b' }).status, 'unmatched');
  assert.equal(rewrite('https://xn--e1afmkfd.a.b/', { from: '{service}-e1afmkfd.a.b', to: '{service}z.a.b' }).status, 'unmatched');
  // Built from plain text, in the first label and in a later one.
  assert.equal(rewrite('https://n--e1afmkfd.a.b/', { from: '{service}.a.b', to: 'x{service}.a.b' }).status, 'unmatched');
  assert.equal(rewrite('https://n--e1afmkfd.a.b/', { from: '{service}.a.b', to: 'q.x{service}.a.b' }).status, 'unmatched');
  assert.equal(rewrite('https://x.a.b/', { from: '{service}.a.b', to: '{service}n--e1afmkfd.a.b' }).status, 'unmatched');
  assert.equal(rewrite('https://xn.a.b/', { from: '{service}.a.b', to: '{service}--e1afmkfd.a.b' }).status, 'unmatched');
  assert.equal(rewrite('https://n--e1afmkfd.a.b/', { from: '{service}.a.b', to: '{service}.x{service}.a.b' }).status, 'unmatched');
  assert.equal(rewrite('https://n--e1afmkfd.a.b/', { from: '{service}.a.b', to: 'x{service}.{service}.a.b' }).status, 'unmatched');
  // Punycode in the fixed part of the templates is not affected, nor are names that only look similar.
  const idn = { from: '{service}.xn--e1afmkfd.b', to: 's.{service}.xn--e1afmkfd.b' };
  assert.equal(rewrite('https://api.xn--e1afmkfd.b/', idn).url, 'https://s.api.xn--e1afmkfd.b/');
  const before = { from: 'xn--e1afmkfd.{service}.b', to: 'xn--e1afmkfd.{service}.c' };
  assert.equal(rewrite('https://xn--e1afmkfd.api.b/', before).url, 'https://xn--e1afmkfd.api.c/');
  const zone = { from: 'a.xn--p1ai', to: 'b.xn--p1ai' };
  assert.equal(rewrite('https://a.xn--p1ai/', zone).url, 'https://b.xn--p1ai/');
  assert.equal(rewrite('https://axn--b.padelapp.club/').status, 'rewritten');
  assert.equal(rewrite('https://xn-a.padelapp.club/').status, 'rewritten');
  const literal = { from: 'xn--e1afmkfd.a.b', to: 'new.a.b' };
  assert.equal(rewrite('https://xn--e1afmkfd.a.b/', literal).url, 'https://new.a.b/');
});

test('N7: underscores in hosts are an explicit option of rules and addresses', () => {
  const yes: RewriteOptions = { via: 'cloud', allowUnderscoreHosts: true };
  const rule = { from: '{service}.my_zone.local', to: '{service}.stage_zone.local' };
  assert.equal(validateRewriteRule(rule), 'rewrite_from_invalid');
  assert.equal(validateRewriteRule({ from: '{service}.a.b', to: '{service}.a_b' }), 'rewrite_to_invalid');
  assert.equal(validateRewriteRule(rule, yes), null);
  assert.equal(rewrite('https://api.my_zone.local/x', rule, yes).url, 'https://api.stage_zone.local/x');
  assert.deepEqual(rewrite('https://api.my_zone.local/x', rule, yes).problems, []);
  assert.deepEqual(rewriteBaseUrl('https://api.my_zone.local/x', rule, HTTPS_ONLY), { ok: false, error: 'rewrite_from_invalid' });
  // {service} stays [a-z0-9-]+ whatever the option says.
  assert.equal(rewrite('https://my_api.my_zone.local/x', rule, yes).status, 'unmatched');
  // An address that is only copied is flagged or not by the same option.
  assert.deepEqual(rewrite('https://a_b.example/x').problems, ['base_url_invalid']);
  assert.deepEqual(rewrite('https://a_b.example/x', RULE, yes).problems, []);
  const input = { name: 's', key: 'stage', existingEnvironments: [], rewrite: rule, services: [] };
  assert.equal(planEnvironmentCopy({ ...input, allowUnderscoreHosts: true }).valid, true);
  assert.equal(planEnvironmentCopy({ ...input, allowUnderscoreHosts: false }).valid, false);
  const copied: CopySourceService[] = [{ serviceId: '1', serviceName: 'a', baseUrl: 'https://a_b.example/x', via: 'cloud' }];
  for (const allowUnderscoreHosts of [true, false]) {
    const plan = planEnvironmentCopy({ ...input, rewrite: RULE, services: copied, allowUnderscoreHosts });
    assert.deepEqual(plan.items[0]?.problems, allowUnderscoreHosts ? [] : ['base_url_invalid']);
  }
  for (const flag of [undefined, null, 1, 'true'] as unknown as boolean[]) {
    assert.equal(validateRewriteRule(rule, { ...HTTPS_ONLY, allowUnderscoreHosts: flag }), 'rewrite_from_invalid', String(flag));
  }
});

test('N6: invisible characters and separators are refused in rules and addresses, also at the edges', () => {
  for (const c of [0xa0, 0x2028, 0x3000, 0xfeff, 0xad, 0x200b, 0xfe0f, 0x2800, 0x09, 0x0a]) {
    const hex = c.toString(16);
    for (const t of [`${cp(c)}{service}.a.b`, `{service}.a.b${cp(c)}`, `{service}.a${cp(c)}.b`]) {
      assert.equal(validateRewriteRule({ from: t, to: 'x.{service}.a.b' }), 'rewrite_from_invalid', hex);
      assert.equal(validateRewriteRule({ from: '{service}.a.b', to: t.replace('.b', '.c') }), 'rewrite_to_invalid', hex);
    }
    assert.equal(validateRewriteRule({ from: cp(c), to: 'a.b' }), 'rewrite_from_invalid', hex);
    assert.equal(validateRewriteRule({ from: 'a.b', to: cp(c) }), 'rewrite_to_invalid', hex);
    for (const url of [`${cp(c)}https://a.padelapp.club/`, `https://a.padelapp.club/${cp(c)}`, `https://a${cp(c)}.padelapp.club/`]) {
      const r = rewrite(url);
      assert.equal(r.matched, false, `${hex} ${url.indexOf(cp(c))}`);
      assert.equal(r.url, url);
    }
  }
  assert.equal(rewrite('  https://a.padelapp.club/x  ').url, 'https://stage.a.padelapp.club/x');
  assert.equal(validateRewriteRule({ from: '  {service}.a.b ', to: ' x.{service}.a.b ' }), null);
  // The same characters hidden by percent-encoding in the host.
  for (const url of ['https://a%E2%80%8B.padelapp.club/', 'https://%61.padelapp.club/', 'https://a%2Epadelapp.club/']) {
    assert.equal(rewrite(url).matched, false, url);
  }
  assert.equal(rewrite('https://u%40x@a.padelapp.club/%61').matched, true);
});

test('a copy cannot add the second production key', () => {
  const plan = planEnvironmentCopy({
    name: 'live', key: 'production', existingEnvironments: [{ name: 'main', key: 'prod' }], rewrite: RULE, services: [],
    allowUnderscoreHosts: false,
  });
  assert.deepEqual(plan.errors, [{ field: 'key', code: 'env_key_production_exists' }]);
  assert.equal(plan.valid, false);
});

test('prefix and suffix are both compared, and may not overlap', () => {
  const rule = { from: 'api-{service}.a.b', to: 'stage-{service}.a.b' };
  assert.equal(rewrite('https://api-x.a.b/', rule).url, 'https://stage-x.a.b/');
  for (const host of ['xyz-x.a.b', 'x.a.b', 'api-.a.b', 'api-x.a.c', 'api-x.y.a.b']) assert.equal(rewrite(`https://${host}/`, rule).status, 'unmatched', host);
  const overlap = { from: 'a.{service}.a', to: 'b.{service}.b' };
  assert.equal(rewrite('https://a.a/', overlap).status, 'unmatched');
  assert.equal(rewrite('https://a.x.a/', overlap).url, 'https://b.x.b/');
});

test('templates: the length limit is inclusive, only spaces is empty, the stand-in of the placeholder is refused', () => {
  const tail = `.${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.`;
  const of = (length: number) => `{service}${tail}${'d'.repeat(length - 9 - tail.length)}`;
  assert.equal(of(253).length, 253);
  assert.equal(validateRewriteRule({ from: of(253), to: 'x.{service}.b' }), null);
  assert.equal(validateRewriteRule({ from: of(254), to: 'x.{service}.b' }), 'rewrite_from_invalid');
  assert.equal(validateRewriteRule({ from: '   ', to: 'a.b' }), 'rewrite_from_empty');
  assert.equal(validateRewriteRule({ from: 'xqzsvcqzx.a.b', to: 'c.d' }), 'rewrite_from_invalid');
  assert.equal(validateRewriteRule({ from: '{service}.a.b', to: '{service}.xqzsvcqzx.b' }), 'rewrite_to_invalid');
});

test('Q-39: http is flagged for a service checked from the cloud, not for one checked through an agent', () => {
  const plan = planEnvironmentCopy({
    name: 's', key: 'stage', existingEnvironments: [], rewrite: RULE, allowUnderscoreHosts: false,
    services: [
      { serviceId: '1', serviceName: 'a', baseUrl: 'http://a.padelapp.club', via: 'cloud' },
      { serviceId: '2', serviceName: 'b', baseUrl: 'http://b.padelapp.club', via: 'agent' },
      { serviceId: '3', serviceName: 'c', baseUrl: 'http://c.padelapp.club', via: undefined as unknown as 'agent' },
    ],
  });
  assert.deepEqual(plan.items.map((i) => [i.needsManualEdit, ...i.problems]), [
    [true, 'base_url_https_required'],
    [false],
    [true, 'base_url_https_required'],
  ]);
});
