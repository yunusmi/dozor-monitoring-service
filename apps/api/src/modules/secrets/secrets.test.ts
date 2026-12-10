// Rules of the secrets module without a database: CA reading, value rules, access of limited members, the answer and the audit
// snapshot, and the route declarations. The HTTP way on a real database is secrets.integration.ts.
import 'reflect-metadata';
import { secretForHeader, secretHeaderIssues } from '@dozor/checkers/cloud';
import { caSecretState } from '@dozor/checkers/data-shared';
import { Secret } from '@dozor/contracts/secrets';
import { describe, expect, it } from 'vitest';
import { brokenCaSecrets } from '../../../../../packages/checkers/src/data-shared/testing/broken-ca.ts';
import { createAuthority, testPki } from '../../../../../packages/checkers/src/data-shared/testing/pki.ts';
import { buildDiff, FoundationError } from '../../app/index.ts';
import { checkRoutes, routesOfModule } from '../../app/route.ts';
import { ARCHIVED_VALUE_PLACES, liveScope, mayChangeWhole, mayWriteValues, seesSecret, shownSecret, shownValueEnvIds, visibleCheckIds } from './access.ts';
import { earliestExpiry, readCaBundle } from './ca.ts';
import { unusableInHeader } from './header-rule.ts';
import { apiModule } from './module.ts';
import { channelCount } from './usage.ts';
import { checkValue, NO_USAGE, valueError } from './values.ts';
import { lastChange, orderEnvIds, secretAudit, secretView, type StoredSecret } from './view.ts';

const ENV_A = '0190a5b0-0000-7000-8000-00000000000a';
const ENV_B = '0190a5b0-0000-7000-8000-00000000000b';
const CHECK_1 = '0190a5b0-0000-7000-8000-0000000000c1';
const CHECK_2 = '0190a5b0-0000-7000-8000-0000000000c2';
const authority = createAuthority('T-033 test CA');
const SOON = new Date(Date.UTC(2027, 0, 15));
const LATER = new Date(Date.UTC(2030, 5, 1));
const soonPem = authority.issue({ name: 'soon', notAfter: SOON }).certPem;
const laterPem = authority.issue({ name: 'later', notAfter: LATER }).certPem;

describe('CA bundles', () => {
  it('reads every block with X509Certificate and answers the earliest end of validity', () => {
    expect(readCaBundle(laterPem)).toEqual({ ok: true, expiresAt: LATER });
    expect(readCaBundle(`${laterPem}\n${soonPem}\n`)).toEqual({ ok: true, expiresAt: SOON });
    expect(readCaBundle(authority.certPem).ok).toBe(true);
  });

  it('refuses anything but certificates: text around them, a broken block, a half block, nothing', () => {
    expect(readCaBundle(`comment\n${laterPem}`).ok).toBe(false);
    // A line of the DER dropped: the block keeps its armour but is no certificate any more.
    expect(readCaBundle(laterPem.split('\n').filter((_, index) => index !== 2).join('\n')).ok).toBe(false);
    expect(readCaBundle(laterPem.slice(0, 80)).ok).toBe(false);
    expect(readCaBundle('').ok).toBe(false);
    expect(readCaBundle('not a certificate').ok).toBe(false);
  });

  it('parses each block once, under exactly the rules of caSecretState of the checkers (T-169)', () => {
    const pki = testPki();
    const good = [pki.ca, `${pki.ca}${pki.otherCa}`, `\n  ${pki.ca}\n\n${pki.otherCa}  \n`, pki.ca.replaceAll('\n', '\r\n'), laterPem, `${laterPem}${soonPem}`];
    const bad = [...brokenCaSecrets().map(([, value]) => value), '', ' ', 'x'.repeat(65_537), `${laterPem}\0`];
    for (const value of [...good, ...bad]) expect(readCaBundle(value).ok, value.slice(0, 40)).toBe(caSecretState(value) === 'ok');
    for (const value of good) expect(readCaBundle(value).ok).toBe(true);
  });

  it('earliestExpiry skips unknown dates', () => {
    expect(earliestExpiry([null, LATER, SOON, null])).toEqual(SOON);
    expect(earliestExpiry([null])).toBeNull();
  });
});

describe('values', () => {
  it('a login is username:password, judged by the type given', () => {
    expect(checkValue('login', 'monitor:pa:ss', NO_USAGE)).toEqual({ ok: true, caExpiresAt: null });
    expect(checkValue('login', 'no-colon', NO_USAGE)).toEqual({ ok: false, problem: 'login_format' });
    expect(checkValue('login', ':password', NO_USAGE)).toEqual({ ok: false, problem: 'login_format' });
    expect(checkValue('password', 'no-colon', NO_USAGE).ok).toBe(true);
  });

  it('a CA value gives its expiry, other types none', () => {
    expect(checkValue('ca_cert', soonPem, NO_USAGE)).toEqual({ ok: true, caExpiresAt: SOON });
    expect(checkValue('ca_cert', 'plain text', NO_USAGE)).toEqual({ ok: false, problem: 'ca_invalid' });
    expect(checkValue('token', soonPem, NO_USAGE)).toEqual({ ok: true, caExpiresAt: null });
  });

  it('plaintextProblem runs first: a lone surrogate or too many bytes are never stored', () => {
    expect(checkValue('password', 'a\uD800b', NO_USAGE)).toEqual({ ok: false, problem: 'not_storable' });
    expect(checkValue('password', 'é'.repeat(40_000), NO_USAGE)).toEqual({ ok: false, problem: 'not_storable' });
  });

  it('a header use refuses what cannot be a header value, behind its prefix (secretHeaderIssues, exact)', () => {
    const usage = { headers: [{ checkId: CHECK_1, prefix: 'Bearer ' }], webhooks: 0 };
    expect(checkValue('token', 'abc.def', usage).ok).toBe(true);
    expect(checkValue('token', 'line\nbreak', usage)).toEqual({ ok: false, problem: 'header_unusable' });
    expect(checkValue('token', 'pasted\n', usage)).toEqual({ ok: false, problem: 'header_unusable' });
    expect(checkValue('token', 'x'.repeat(5000), usage)).toEqual({ ok: false, problem: 'header_unusable' });
    expect(checkValue('token', 'line\nbreak', NO_USAGE).ok).toBe(true);
    expect(unusableInHeader('pasted\n', '', 'trim_line_breaks')).toBe(false);
  });

  it('a webhook use needs 16..256 bytes (webhookSecretProblem)', () => {
    const usage = { headers: [], webhooks: 1 };
    expect(checkValue('token', 'short', usage)).toEqual({ ok: false, problem: 'webhook_unusable' });
    expect(checkValue('token', 'x'.repeat(16), usage).ok).toBe(true);
    expect(checkValue('token', 'x'.repeat(257), usage)).toEqual({ ok: false, problem: 'webhook_unusable' });
  });

  it('the webhook count fails closed: anything but a whole number of channels throws instead of reading as none (T-177)', () => {
    expect(channelCount(0)).toBe(0);
    expect(channelCount(3)).toBe(3);
    for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => channelCount(bad)).toThrow(FoundationError);
    }
  });

  it('an error names the field and the rule (the message is fixed per rule)', () => {
    const error = valueError('header_unusable', 'body.values.0.value');
    expect(error).toMatchObject({ code: 'validation_failed', status: 400, field: 'body.values.0.value' });
  });
});

describe('limited members', () => {
  const scope = [ENV_A];
  it('see a secret with a value in their environments, and only those values', () => {
    expect(seesSecret(null, [])).toBe(true);
    expect(seesSecret(scope, [null])).toBe(false);
    expect(seesSecret(scope, [null, ENV_B])).toBe(false);
    expect(seesSecret(scope, [ENV_B, ENV_A])).toBe(true);
    expect(shownValueEnvIds(scope, [null, ENV_A, ENV_B])).toEqual([ENV_A]);
    expect(shownValueEnvIds(null, [null, ENV_B])).toEqual([null, ENV_B]);
  });

  it('write only values of their environments, never the default', () => {
    expect(mayWriteValues(scope, [ENV_A])).toBe(true);
    expect(mayWriteValues(scope, [ENV_A, ENV_B])).toBe(false);
    expect(mayWriteValues(scope, [null])).toBe(false);
    expect(mayWriteValues(null, [null, ENV_B])).toBe(true);
  });

  it('rename, retype or delete only a secret wholly inside their environments', () => {
    expect(mayChangeWhole(scope, [ENV_A])).toBe(true);
    expect(mayChangeWhole(scope, [ENV_A, null])).toBe(false);
    expect(mayChangeWhole(scope, [ENV_A, ENV_B])).toBe(false);
    expect(mayChangeWhole(scope, [])).toBe(false);
    expect(mayChangeWhole(null, [null])).toBe(true);
  });

  it('used_by shows only the checks objectView lets them see', () => {
    const uses = [
      { checkId: CHECK_1, envIds: null, serviceEnvIds: [ENV_A, ENV_B] },
      { checkId: CHECK_2, envIds: [ENV_B], serviceEnvIds: [ENV_A, ENV_B] },
    ];
    expect(visibleCheckIds({ role: 'admin', envScope: null }, uses, [])).toEqual([CHECK_1, CHECK_2]);
    expect(visibleCheckIds({ role: 'admin', envScope: scope }, uses, [ENV_A, ENV_B])).toEqual([CHECK_1]);
  });
});

describe('the answer and the audit', () => {
  const secret: StoredSecret = {
    id: '0190a5b0-0000-7000-8000-0000000000ee',
    name: 'pg-root-ca',
    type: 'ca_cert',
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    values: [
      { envId: ENV_B, updatedAt: new Date('2026-12-03T10:00:00.000Z') },
      { envId: null, updatedAt: new Date('2026-12-02T10:00:00.000Z') },
    ],
  };

  it('fits the contract, orders the environments, takes the last change of a value', () => {
    const view = secretView(secret, [CHECK_2, CHECK_1, CHECK_2], null, SOON);
    expect(Secret.parse(view)).toEqual({
      id: secret.id,
      name: 'pg-root-ca',
      type: 'ca_cert',
      used_by: [CHECK_1, CHECK_2],
      value_env_ids: [null, ENV_B],
      ca_expires_at: SOON.toISOString(),
      updated_at: '2026-12-03T10:00:00.000Z',
    });
    expect(view.ca_expires_at).toBe(SOON.toISOString());
    expect(secretView({ ...secret, type: 'token' }, [], null, SOON).ca_expires_at).toBeNull();
    expect(lastChange({ ...secret, values: [] }).toISOString()).toBe('2026-12-01T10:00:00.000Z');
    expect(orderEnvIds([ENV_B, null, ENV_A, ENV_B])).toEqual([null, ENV_A, ENV_B]);
  });

  it('a limited reader is not shown the default value', () => {
    expect(secretView(secret, [], [ENV_B], null).value_env_ids).toEqual([ENV_B]);
  });

  it('the audit diff names the rotated environments and nothing that looks like a value', () => {
    const diff = buildDiff(secretAudit(secret), secretAudit(secret, [null]));
    expect(diff).toEqual({ before: {}, after: { rotated: ['default'] } });
    const created = JSON.stringify(buildDiff(null, secretAudit(secret)));
    expect(created).toContain('pg-root-ca');
    expect(created).toContain(ENV_B);
    expect(created).not.toMatch(/value|BEGIN/i);
  });
});

describe('routes', () => {
  it('every endpoint of the contract is bound once, with an action of the role of its descriptor', () => {
    const routes = routesOfModule(apiModule.module);
    expect(routes.map((route) => route.endpoint.id).sort()).toEqual(['secrets.create', 'secrets.delete', 'secrets.list', 'secrets.update']);
    expect(() => checkRoutes(routes)).not.toThrow();
    expect(routes.every((route) => route.action === 'secrets.manage')).toBe(true);
  });
});

describe('ca_expires_at in the contract (T-159)', () => {
  const base = { id: '11111111-1111-4111-8111-111111111111', name: 'x', type: 'token', used_by: [], value_env_ids: [], updated_at: '2026-12-03T10:00:00.000Z' };
  it('is optional and nullable, and a date is kept', () => {
    expect(Secret.parse(base)).not.toHaveProperty('ca_expires_at');
    expect(Secret.parse({ ...base, ca_expires_at: null }).ca_expires_at).toBeNull();
    expect(Secret.parse({ ...base, ca_expires_at: '2027-01-01T00:00:00.000Z' }).ca_expires_at).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('the header rule comes from the package entry (T-159)', () => {
  it('@dozor/checkers/cloud exports the rule the API applies', () => {
    expect(secretHeaderIssues('abc', 'Bearer ', 'exact')).toHaveLength(0);
    expect(secretHeaderIssues(['a', 'b'].join(String.fromCharCode(10)), '', 'exact').length).toBeGreaterThan(0);
    expect(secretForHeader(`abc${String.fromCharCode(10)}`, 'trim_line_breaks')).toBe('abc');
  });
});

describe('archived environments grant nothing (T-177)', () => {
  const archived = new Set([ENV_B]);
  const at = new Date(0);
  const secret = { id: CHECK_1, name: 'db', type: 'password' as const, updatedAt: at, values: [{ envId: null, updatedAt: at }, { envId: ENV_A, updatedAt: at }, { envId: ENV_B, updatedAt: at }] };

  it('a limited scope loses its archived environments and only narrows; every environment stays every environment', () => {
    expect(liveScope([ENV_A, ENV_B], archived)).toEqual([ENV_A]);
    expect(liveScope([ENV_B], archived)).toEqual([]);
    expect(liveScope(null, archived)).toBeNull();
    expect(liveScope([ENV_B], new Set())).toEqual([ENV_B]);
    // a reader limited to an archived environment sees no secret through it
    expect(seesSecret(liveScope([ENV_B], archived), [ENV_B])).toBe(false);
  });

  it('INTERIM hidden: the values of an archived environment are not shown, the default value is; listed would show them', () => {
    expect(ARCHIVED_VALUE_PLACES).toBe('hidden');
    expect(shownSecret(secret, archived).values.map((v) => v.envId)).toEqual([null, ENV_A]);
    expect(secretView(shownSecret(secret, archived), [], null, null).value_env_ids).toEqual([null, ENV_A]);
    expect(shownSecret(secret, archived, 'listed').values).toHaveLength(3);
    expect(shownSecret(secret, new Set())).toBe(secret);
    // the stored secret, which the audit records, keeps every place
    expect(secret.values).toHaveLength(3);
  });
});
