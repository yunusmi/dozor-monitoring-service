// The company-required second factor (T-382) without a database: the decision, the policy parameters, and what the check reads.
// The reads against the real policies of org_settings and user_credentials: orgs.integration.ts and app/company-mfa.integration.ts.
import type { TenantScope } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import type { Principal } from '../../app/auth.ts';
import type { ApiModels } from '../../app/tokens.ts';
import {
  checkCompanyMfaPolicy,
  companyMfaRefused,
  type CompanyMfaPolicy,
  EXISTING_SESSION_GRACES,
  OWNERS_UNDER_COMPANY_MFA,
  companySecondFactorMissing,
  hasSecondFactor,
  secondFactorOf,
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

/** A tenant scope with org_settings only (the tenant scope carries no app.user_id: no credentials there); records what was asked. */
function fakeScope(settings: { mfaRequired: boolean } | null) {
  const asked: string[] = [];
  const scope = {
    orgId: '0190a5b0-0000-7000-8000-0000000000aa',
    transaction: {},
    models: {
      OrgSettings: { findOne: (options: { where: Record<string, unknown> }) => { asked.push(`settings:${String(options.where['orgId'])}`); return Promise.resolve(settings); } },
    },
  };
  return { scope: scope as unknown as TenantScope<ApiModels>, asked };
}

const MEMBER = { userId: '0190a5b0-0000-7000-8000-000000000001', role: 'engineer' };

describe('the check of a request', () => {
  it('not required (or no settings row): passes after one read of the settings, whatever the second factor', async () => {
    for (const settings of [{ mfaRequired: false }, null]) {
      for (const secondFactor of [true, false]) {
        const { scope, asked } = fakeScope(settings);
        expect(await companySecondFactorMissing(scope, MEMBER, EVERYONE, secondFactor)).toBe(false);
        expect(asked).toEqual([`settings:${scope.orgId}`]);
      }
    }
  });

  it('required: refused without a second factor, passes with one; one read of the settings and nothing else', async () => {
    const without = fakeScope({ mfaRequired: true });
    expect(await companySecondFactorMissing(without.scope, MEMBER, EVERYONE, false)).toBe(true);
    const withOne = fakeScope({ mfaRequired: true });
    expect(await companySecondFactorMissing(withOne.scope, MEMBER, EVERYONE, true)).toBe(false);
    expect(withOne.asked).toEqual([`settings:${withOne.scope.orgId}`]);
  });

  it('owners exempt: the owner passes without TOTP, an admin does not', async () => {
    expect(await companySecondFactorMissing(fakeScope({ mfaRequired: true }).scope, { role: 'owner' }, OWNERS_FREE, false)).toBe(false);
    expect(await companySecondFactorMissing(fakeScope({ mfaRequired: true }).scope, { role: 'admin' }, OWNERS_FREE, false)).toBe(true);
  });

  it('a failed read is passed on, never taken for "not required"', async () => {
    const broken = { ...fakeScope(null).scope, models: { OrgSettings: { findOne: () => Promise.reject(new Error('db down')) } } } as unknown as TenantScope<ApiModels>;
    await expect(companySecondFactorMissing(broken, MEMBER, EVERYONE, false)).rejects.toThrow('db down');
  });
});

describe('the second factor of the authentication', () => {
  const person = { kind: 'user', userId: MEMBER.userId, via: 'session', sessionId: null, source: 'web' } as const;

  it('only a person whose authenticator said true has one; missing, false or any other principal: none (fail closed)', () => {
    expect(secondFactorOf({ ...person, secondFactor: true })).toBe(true);
    expect(secondFactorOf({ ...person, secondFactor: false })).toBe(false);
    expect(secondFactorOf(person)).toBe(false);
    const others: Principal[] = [
      { kind: 'anonymous' },
      { kind: 'token', tokenId: MEMBER.userId, orgId: MEMBER.userId, scopes: [], envScope: null },
      { kind: 'agent', agentId: MEMBER.userId, orgId: MEMBER.userId },
    ];
    for (const principal of others) expect(secondFactorOf(principal)).toBe(false);
  });

  it('the read of the authenticator: the own credentials row; no TOTP, a column the read did not bring, no row: none', async () => {
    const asked: unknown[] = [];
    const scopeWith = (row: { totpEnabledAt?: Date | null } | null) =>
      ({ transaction: {}, models: { UserCredential: { findOne: (options: { where: unknown }) => { asked.push(options.where); return Promise.resolve(row); } } } }) as unknown as Parameters<typeof hasSecondFactor>[0];
    expect(await hasSecondFactor(scopeWith({ totpEnabledAt: new Date('2026-12-01T00:00:00Z') }), MEMBER.userId)).toBe(true);
    expect(asked).toEqual([{ userId: MEMBER.userId }]);
    for (const row of [{ totpEnabledAt: null }, {}, null]) expect(await hasSecondFactor(scopeWith(row), MEMBER.userId)).toBe(false);
  });
});
