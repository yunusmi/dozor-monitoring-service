// The company-required second factor (T-382) without a database: the decision, the policy parameters, and what the check reads.
// The reads against the real policies of org_settings and user_credentials: orgs.integration.ts and app/company-mfa.integration.ts.
import type { TenantScope } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import type { ApiDatabase, ApiModels } from '../../app/tokens.ts';
import {
  checkCompanyMfaPolicy,
  companyMfaRefused,
  type CompanyMfaPolicy,
  EXISTING_SESSION_GRACES,
  OWNERS_UNDER_COMPANY_MFA,
  companySecondFactorMissing,
  secondFactorReader,
  SHIPPED_COMPANY_MFA,
} from './company-mfa.ts';

const EVERYONE: CompanyMfaPolicy = { owners: 'required', grace: 'none' };
const OWNERS_FREE: CompanyMfaPolicy = { owners: 'exempt', grace: 'none' };
const ROLES = ['owner', 'admin', 'engineer', 'viewer'];

describe('who is refused the company', () => {
  it('nobody while the company does not require it, with or without a second factor', () => {
    for (const role of ROLES) {
      for (const secondFactor of [true, false]) {
        expect(companyMfaRefused({ required: false, role, secondFactor }, EVERYONE)).toBe(false);
        expect(companyMfaRefused({ required: false, role, secondFactor }, OWNERS_FREE)).toBe(false);
      }
    }
  });

  it('required: every member without one, owners too; with one nobody', () => {
    for (const role of ROLES) {
      expect(companyMfaRefused({ required: true, role, secondFactor: false }, EVERYONE)).toBe(true);
      expect(companyMfaRefused({ required: true, role, secondFactor: true }, EVERYONE)).toBe(false);
    }
  });

  it('owners exempt: only the owner passes without one; an unknown or empty role is never taken for an owner', () => {
    expect(companyMfaRefused({ required: true, role: 'owner', secondFactor: false }, OWNERS_FREE)).toBe(false);
    for (const role of ['admin', 'engineer', 'viewer', 'Owner', '', 'owner ']) {
      expect(companyMfaRefused({ required: true, role, secondFactor: false }, OWNERS_FREE)).toBe(true);
    }
  });
});

describe('the policy is a parameter without a default', () => {
  it('every combination of the known values is accepted; the shipped one binds everyone at once (INTERIM)', () => {
    expect(SHIPPED_COMPANY_MFA).toEqual({ owners: 'required', grace: 'none' });
    for (const owners of OWNERS_UNDER_COMPANY_MFA) {
      for (const grace of EXISTING_SESSION_GRACES) expect(checkCompanyMfaPolicy({ owners, grace })).toEqual({ owners, grace });
    }
  });

  it('a value outside the lists refuses to start', () => {
    for (const owners of ['all', '', undefined]) {
      expect(() => checkCompanyMfaPolicy({ owners, grace: 'none' } as unknown as CompanyMfaPolicy)).toThrow(/owners/);
    }
    for (const grace of ['1h', '', undefined]) {
      expect(() => checkCompanyMfaPolicy({ owners: 'required', grace } as unknown as CompanyMfaPolicy)).toThrow(/grace/);
    }
  });
});

/**
 * A tenant scope with org_settings only (it has no credentials to read: the tenant scope carries no app.user_id), and a reader of the
 * second factor; both record what was asked.
 */
function fakeScope(settings: { mfaRequired: boolean } | null, secondFactor: boolean) {
  const asked: string[] = [];
  const scope = {
    orgId: '0190a5b0-0000-7000-8000-0000000000aa',
    transaction: {},
    models: {
      OrgSettings: { findOne: (options: { where: Record<string, unknown> }) => { asked.push(`settings:${String(options.where['orgId'])}`); return Promise.resolve(settings); } },
    },
  };
  const read = (userId: string) => {
    asked.push(`second factor:${userId}`);
    return Promise.resolve(secondFactor);
  };
  return { scope: scope as unknown as TenantScope<ApiModels>, read, asked };
}

const MEMBER = { userId: '0190a5b0-0000-7000-8000-000000000001', role: 'engineer' };

describe('the check of a request', () => {
  it('not required (or no settings row): passes after one read, the second factor is not read', async () => {
    for (const settings of [{ mfaRequired: false }, null]) {
      const { scope, read, asked } = fakeScope(settings, false);
      expect(await companySecondFactorMissing(scope, MEMBER, EVERYONE, read)).toBe(false);
      expect(asked).toEqual([`settings:${scope.orgId}`]);
    }
  });

  it('required and TOTP on: passes; the second factor of the member is read', async () => {
    const { scope, read, asked } = fakeScope({ mfaRequired: true }, true);
    expect(await companySecondFactorMissing(scope, MEMBER, EVERYONE, read)).toBe(false);
    expect(asked).toEqual([`settings:${scope.orgId}`, `second factor:${MEMBER.userId}`]);
  });

  it('required and no second factor: refused', async () => {
    const { scope, read } = fakeScope({ mfaRequired: true }, false);
    expect(await companySecondFactorMissing(scope, MEMBER, EVERYONE, read)).toBe(true);
  });

  it('owners exempt: the owner passes without TOTP, an admin does not', async () => {
    const owner = fakeScope({ mfaRequired: true }, false);
    expect(await companySecondFactorMissing(owner.scope, { ...MEMBER, role: 'owner' }, OWNERS_FREE, owner.read)).toBe(false);
    const admin = fakeScope({ mfaRequired: true }, false);
    expect(await companySecondFactorMissing(admin.scope, { ...MEMBER, role: 'admin' }, OWNERS_FREE, admin.read)).toBe(true);
  });

  it('a failed read is passed on, never taken for "not required" or for a second factor', async () => {
    const { scope, read } = fakeScope(null, false);
    const broken = { ...scope, models: { OrgSettings: { findOne: () => Promise.reject(new Error('db down')) } } } as unknown as TenantScope<ApiModels>;
    await expect(companySecondFactorMissing(broken, MEMBER, EVERYONE, read)).rejects.toThrow('db down');
    const required = fakeScope({ mfaRequired: true }, false);
    await expect(companySecondFactorMissing(required.scope, MEMBER, EVERYONE, () => Promise.reject(new Error('pool timeout')))).rejects.toThrow('pool timeout');
  });
});

describe('the reader of the second factor', () => {
  /** A database whose account scope answers the given credentials row; records the person of every scope opened. */
  function fakeDb(credentials: { totpEnabledAt?: Date | null } | null) {
    const opened: string[] = [];
    const asked: unknown[] = [];
    const db = {
      tenant: () => Promise.reject(new Error('no tenant scope here')),
      user: (userId: string, fn: (scope: unknown) => Promise<unknown>) => {
        opened.push(userId);
        return fn({ userId, transaction: {}, models: { UserCredential: { findOne: (options: { where: unknown }) => { asked.push(options.where); return Promise.resolve(credentials); } } } });
      },
    };
    return { db: db as unknown as ApiDatabase, opened, asked };
  }

  it('reads the own credentials row of the person in an account scope of that person', async () => {
    const { db, opened, asked } = fakeDb({ totpEnabledAt: new Date('2026-12-01T00:00:00Z') });
    expect(await secondFactorReader(db)(MEMBER.userId)).toBe(true);
    expect(opened).toEqual([MEMBER.userId]);
    expect(asked).toEqual([{ userId: MEMBER.userId }]);
  });

  it('no TOTP, a row whose read did not bring the column, no row (or one the scope cannot see): no second factor', async () => {
    // {} : undefined is not a second factor either (fail closed).
    for (const credentials of [{ totpEnabledAt: null }, {}, null]) {
      expect(await secondFactorReader(fakeDb(credentials).db)(MEMBER.userId)).toBe(false);
    }
  });
});
