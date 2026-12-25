import { describe, expect, it } from 'vitest';
import { configuredRegions } from '@dozor/contracts/common';
import { CreateOrgRequest } from '@dozor/contracts/orgs';
import { newCompanyRegion } from './regions.ts';

describe('T-463 company storage', () => {
  it('lets the server assign the only region for new and legacy clients', () => {
    const body = { name: 'Test', timezone: 'UTC', environments: [{ name: 'Production', key: 'production' }] };
    expect(CreateOrgRequest.safeParse(body).success).toBe(true);
    expect(CreateOrgRequest.safeParse({ ...body, region: 'unknown' }).success).toBe(false);
    expect(newCompanyRegion(configuredRegions(undefined))).toBe('ru');
    expect(newCompanyRegion(configuredRegions('eu'), 'ru')).toBe('eu');
  });
  it('requires an explicit choice on installations with multiple regions', () => {
    const both = configuredRegions('eu, ru');
    expect(() => newCompanyRegion(both)).toThrow(/select an available/);
    expect(newCompanyRegion(both, 'eu')).toBe('eu');
    expect(newCompanyRegion(both, 'ru')).toBe('ru');
  });
  it.each(['', 'ru,ru', 'ru,unknown', 'ru,'])('refuses invalid configuration %s', (value) => {
    expect(() => configuredRegions(value)).toThrow();
  });
});
