// The panel keeps copies of the contract's constants (types.ts, credential.ts) so its bundle does not carry zod. This test pins every
// copy to `@dozor/contracts/admin` and checks that the fake answers like the contract, so a change on either side turns this red.
import {
  AbuseFlag,
  AbuseFlagsResponse,
  COMPANY_STATES as CONTRACT_COMPANY_STATES,
  CompaniesResponse,
  HEALTH_STATES as CONTRACT_HEALTH_STATES,
  HealthKey,
  HealthSnapshot,
  RegionsResponse,
  MAX_ADMIN_PAGE,
  MAX_HEALTH_COMPONENTS,
  MAX_OPEN_FLAGS as CONTRACT_MAX_OPEN_FLAGS,
  OPERATOR_CREDENTIAL_PATTERN,
  OPERATOR_CREDENTIAL_PREFIX,
  REGION_FILTERS as CONTRACT_REGION_FILTERS,
  SIGNUP_FLAGS as CONTRACT_SIGNUP_FLAGS,
  SignupsResponse,
  adminEndpoints,
} from '@dozor/contracts/admin';
import { REGIONS as CONTRACT_REGIONS } from '@dozor/contracts/common';
import { describe, expect, it } from 'vitest';
import { CREDENTIAL_PATTERN, OPERATOR_PREFIX } from '../auth/credential';
import { createFakeAdminApi, FAKE_COMPANIES, FAKE_HEALTH, FAKE_ORG, FAKE_SIGNUPS } from './fake';
import {
  ADMIN_ROUTES,
  HEALTH_STATES,
  MAX_OPEN_FLAGS,
  MAX_PAGE,
  MAX_PROBES,
  PROBE_KEY,
  REGION_FILTERS,
  REGIONS,
  SERVER_COMPANY_STATES,
  SIGNUP_FLAGS,
} from './types';

const KEY = `dz_op_${'A'.repeat(43)}`;

describe('the copies of the contract constants', () => {
  it('enums and limits are the contract values', () => {
    expect(HEALTH_STATES).toEqual(CONTRACT_HEALTH_STATES);
    expect(SIGNUP_FLAGS).toEqual(CONTRACT_SIGNUP_FLAGS);
    expect(SERVER_COMPANY_STATES).toEqual(CONTRACT_COMPANY_STATES);
    expect(REGIONS).toEqual(CONTRACT_REGIONS);
    expect(REGION_FILTERS).toEqual(CONTRACT_REGION_FILTERS);
    expect(MAX_PAGE).toBe(MAX_ADMIN_PAGE);
    expect(MAX_PROBES).toBe(MAX_HEALTH_COMPONENTS);
    expect(MAX_OPEN_FLAGS).toBe(CONTRACT_MAX_OPEN_FLAGS);
  });

  it('the credential pattern and the part-name pattern are the contract ones', () => {
    expect(OPERATOR_PREFIX).toBe(OPERATOR_CREDENTIAL_PREFIX);
    expect(CREDENTIAL_PATTERN.source).toBe(OPERATOR_CREDENTIAL_PATTERN.source);
    expect(CREDENTIAL_PATTERN.flags).toBe(OPERATOR_CREDENTIAL_PATTERN.flags);
    for (const key of ['api', 'queue_notify', 'a'.repeat(40), 'a'.repeat(41), 'Bad', '', 'a-b']) {
      expect(PROBE_KEY.test(key), key).toBe(HealthKey.safeParse(key).success);
    }
  });

  it('the panel knows every route of the operator API, with its method', () => {
    const routes = adminEndpoints.map((e) => `${e.method} ${e.path}`).sort();
    expect(routes).toEqual(
      [
        `GET ${ADMIN_ROUTES.health}`,
        `GET ${ADMIN_ROUTES.limits}`,
        `GET ${ADMIN_ROUTES.regions}`,
        `GET ${ADMIN_ROUTES.companies}`,
        `GET ${ADMIN_ROUTES.audit}`,
        `GET ${ADMIN_ROUTES.signups}`,
        `GET ${ADMIN_ROUTES.abuseFlags}`,
        // Read by no section yet: the flags of one company (the abuse section lists all open flags instead).
        'GET /api/admin/v1/companies/{org}/flags',
        `PUT ${ADMIN_ROUTES.flagSet}`,
        `DELETE ${ADMIN_ROUTES.flagClear}`,
      ].sort(),
    );
  });
});

describe('the fake answers like the contract', () => {
  it('health, companies and sign-ups parse with the contract schemas', () => {
    expect(HealthSnapshot.safeParse(FAKE_HEALTH).success).toBe(true);
    expect(CompaniesResponse.safeParse(FAKE_COMPANIES).success).toBe(true);
    expect(SignupsResponse.safeParse(FAKE_SIGNUPS).success).toBe(true);
  });

  it('flags and their changes parse with the contract schemas', async () => {
    const api = createFakeAdminApi();
    expect(RegionsResponse.safeParse(await api.regions({ credential: KEY })).success).toBe(true);
    expect(AbuseFlagsResponse.safeParse(await api.abuseFlags({ credential: KEY })).success).toBe(true);
    expect(AbuseFlag.safeParse(await api.setFlag({ credential: KEY }, { org: FAKE_ORG.company, flag: 'port_scan' })).success).toBe(true);
  });
});
