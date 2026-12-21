// The company-required second factor (T-382) without a database: the decision, the policy parameters, and what the check reads.
// The reads against the real policies of org_settings and user_credentials: orgs.integration.ts.
import type { TenantScope } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/errors.ts';
import type { ApiModels } from '../../app/tokens.ts';
import {
  assertCompanySecondFactor,
  checkCompanyMfaPolicy,
  companyMfaRefused,
  type CompanyMfaPolicy,
  EXISTING_SESSION_GRACES,
  OWNERS_UNDER_COMPANY_MFA,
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

/** A tenant scope whose two models answer from the given rows and record what was asked. */
function fakeScope(settings: { mfaRequired: boolean } | null, credentials: { totpEnabledAt?: Date | null } | null) {
  const asked: string[] = [];
  const scope = {
    orgId: '0190a5b0-0000-7000-8000-0000000000aa',
    transaction: {},
    models: {
      OrgSettings: { findOne: (options: { where: Record<string, unknown> }) => { asked.push(`settings:${String(options.where['orgId'])}`); return Promise.resolve(settings); } },
      UserCredential: { findOne: (options: { where: Record<string, unknown> }) => { asked.push(`credentials:${String(options.where['userId'])}`); return Promise.resolve(credentials); } },
    },
  };
  return { scope: scope as unknown as TenantScope<ApiModels>, asked };
}

const MEMBER = { userId: '0190a5b0-0000-7000-8000-000000000001', role: 'engineer' };

async function refusal(run: Promise<void>): Promise<ApiError | null> {
  try {
    await run;
    return null;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
}

describe('the check of a request', () => {
  it('not required (or no settings row): passes after one read, the credentials are not read', async () => {
    for (const settings of [{ mfaRequired: false }, null]) {
      const { scope, asked } = fakeScope(settings, null);
      expect(await refusal(assertCompanySecondFactor(scope, MEMBER, EVERYONE))).toBeNull();
      expect(asked).toEqual([`settings:${scope.orgId}`]);
    }
  });

  it('required and TOTP on: passes; the credentials of the member are read', async () => {
    const { scope, asked } = fakeScope({ mfaRequired: true }, { totpEnabledAt: new Date('2026-12-01T00:00:00Z') });
    expect(await refusal(assertCompanySecondFactor(scope, MEMBER, EVERYONE))).toBeNull();
    expect(asked).toEqual([`settings:${scope.orgId}`, `credentials:${MEMBER.userId}`]);
  });

  it('required and no TOTP, no credentials row, or a row the scope cannot see: 403 mfa_required, no field', async () => {
    // {} : a row whose read did not bring the column (undefined) is not a second factor either.
    for (const credentials of [{ totpEnabledAt: null }, {}, null]) {
      const { scope } = fakeScope({ mfaRequired: true }, credentials);
      const error = await refusal(assertCompanySecondFactor(scope, MEMBER, EVERYONE));
      expect(error).toMatchObject({ code: 'mfa_required', status: 403, field: undefined });
    }
  });

  it('owners exempt: the owner passes without TOTP, an admin does not', async () => {
    const owner = fakeScope({ mfaRequired: true }, { totpEnabledAt: null });
    expect(await refusal(assertCompanySecondFactor(owner.scope, { ...MEMBER, role: 'owner' }, OWNERS_FREE))).toBeNull();
    const admin = fakeScope({ mfaRequired: true }, { totpEnabledAt: null });
    expect(await refusal(assertCompanySecondFactor(admin.scope, { ...MEMBER, role: 'admin' }, OWNERS_FREE))).toMatchObject({ code: 'mfa_required' });
  });

  it('a failed read is passed on, never taken for "not required"', async () => {
    const { scope } = fakeScope(null, null);
    const broken = { ...scope, models: { ...scope.models, OrgSettings: { findOne: () => Promise.reject(new Error('db down')) } } } as unknown as TenantScope<ApiModels>;
    await expect(assertCompanySecondFactor(broken, MEMBER, EVERYONE)).rejects.toThrow('db down');
  });
});
