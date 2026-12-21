// GET /me/orgs (T-374): the answer built from the rows of the account scope. The database side (policies: only my companies, a removed
// membership disappears) is me-orgs.integration.ts.
import { describe, expect, it } from 'vitest';
import { MAX_ME_ORGS, MeOrgsResponse } from '@dozor/contracts/me';
import { StoredAccessError } from '@dozor/database/models/core';
import { companiesOf, firstCompanies, type EnvironmentRow } from './orgs.ts';

const A = '0193b3a0-0000-7000-8000-00000000000a';
const B = '0193b3a0-0000-7000-8000-00000000000b';
const PROD_A = '0193b3a0-0000-7000-8000-0000000000a1';
const STAGE_A = '0193b3a0-0000-7000-8000-0000000000a2';
const PROD_B = '0193b3a0-0000-7000-8000-0000000000b1';
const GONE = '0193b3a0-0000-7000-8000-0000000000ff';

const membership = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  org_id: A,
  name: 'Acme',
  slug: 'acme',
  timezone: 'Europe/Moscow',
  role: 'owner',
  scope_kind: 'all',
  env_scope: [],
  ...over,
});
const ENVS: EnvironmentRow[] = [
  { orgId: A, id: PROD_A, key: 'production', name: 'Production' },
  { orgId: B, id: PROD_B, key: 'production', name: 'Prod B' },
  { orgId: A, id: STAGE_A, key: 'staging', name: 'Staging' },
];

describe('firstCompanies: at most MAX_ME_ORGS, and whether the person is in more', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => membership({ name: `c${String(i)}` }));
  it('up to MAX_ME_ORGS rows: all of them, not truncated', () => {
    expect(firstCompanies([])).toEqual({ memberships: [], truncated: false });
    const full = firstCompanies(rows(MAX_ME_ORGS));
    expect(full.memberships).toHaveLength(MAX_ME_ORGS);
    expect(full.truncated).toBe(false);
  });
  it('one row more (the extra one read): the first MAX_ME_ORGS, truncated', () => {
    const more = firstCompanies(rows(MAX_ME_ORGS + 1));
    expect(more.memberships).toHaveLength(MAX_ME_ORGS);
    expect(more.memberships.at(-1)?.['name']).toBe(`c${String(MAX_ME_ORGS - 1)}`);
    expect(more.truncated).toBe(true);
    expect(companiesOf(more.memberships.slice(0, 1), ENVS, more.truncated).truncated).toBe(true);
  });
});

describe('companiesOf (GET /me/orgs)', () => {
  it('an account without a company gets an empty list', () => {
    expect(companiesOf([], ENVS)).toEqual({ items: [], truncated: false });
  });

  it('every company with its own environments in the order given, role and env_scope null for an unlimited member', () => {
    const answer = companiesOf([membership(), membership({ org_id: B, name: 'Beta', slug: 'beta', role: 'engineer' })], ENVS);
    expect(answer).toEqual({
      items: [
        {
          id: A,
          name: 'Acme',
          slug: 'acme',
          timezone: 'Europe/Moscow',
          role: 'owner',
          env_scope: null,
          environments: [
            { id: PROD_A, key: 'production', name: 'Production' },
            { id: STAGE_A, key: 'staging', name: 'Staging' },
          ],
        },
        { id: B, name: 'Beta', slug: 'beta', timezone: 'Europe/Moscow', role: 'engineer', env_scope: null, environments: [{ id: PROD_B, key: 'production', name: 'Prod B' }] },
      ],
      truncated: false,
    });
    expect(MeOrgsResponse.safeParse(answer).success).toBe(true);
  });

  it('a limited member reaches only the environments of the scope; env_scope drops ids of environments that are gone or archived', () => {
    const answer = companiesOf([membership({ role: 'viewer', scope_kind: 'list', env_scope: [STAGE_A.toUpperCase(), GONE] })], ENVS);
    const [company] = answer.items;
    expect(company?.environments).toEqual([{ id: STAGE_A, key: 'staging', name: 'Staging' }]);
    expect(company?.env_scope).toEqual([STAGE_A]);
  });

  it('an empty scope reaches nothing (never widened to every environment)', () => {
    const [company] = companiesOf([membership({ role: 'viewer', scope_kind: 'list', env_scope: [] })], ENVS).items;
    expect(company?.env_scope).toEqual([]);
    expect(company?.environments).toEqual([]);
  });

  it('a company whose environments are all archived or gone is listed with none', () => {
    const [company] = companiesOf([membership({ org_id: '0193b3a0-0000-7000-8000-0000000000cc' })], ENVS).items;
    expect(company?.environments).toEqual([]);
    expect(company?.env_scope).toBeNull();
  });

  it('a stored value the answer cannot carry fails the request instead of guessing the rights', () => {
    const fails = (over: Record<string, unknown>) => () => companiesOf([membership(over)], ENVS);
    expect(fails({ role: 'superuser' })).toThrow(StoredAccessError);
    expect(fails({ role: null })).toThrow(StoredAccessError);
    expect(fails({ scope_kind: 'some' })).toThrow(StoredAccessError);
    expect(fails({ scope_kind: 'all', env_scope: [PROD_A] })).toThrow(StoredAccessError);
    expect(fails({ scope_kind: 'list', env_scope: null })).toThrow(StoredAccessError);
    expect(fails({ scope_kind: 'list', env_scope: '{}' })).toThrow(StoredAccessError);
    expect(fails({ org_id: undefined })).toThrow(StoredAccessError);
    expect(fails({ slug: '' })).toThrow(StoredAccessError);
    expect(fails({ timezone: 7 })).toThrow(StoredAccessError);
  });
});
