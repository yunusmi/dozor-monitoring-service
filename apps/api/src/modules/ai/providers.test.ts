import { describe, expect, it } from 'vitest';
import { createFakeProvider, type AiProviders } from '@dozor/contracts/incidents/ai';
import { aiState } from './providers.ts';

const fake = createFakeProvider();
const providers: AiProviders = { forRegion: (region) => (region === 'eu' ? fake : null) };
const company = (row: Record<string, unknown> | null) => (sql: string, values?: readonly unknown[]) => {
  expect(sql).toBe('SELECT region, ai_enabled FROM orgs WHERE id = $1');
  expect(values).toEqual(['org']);
  return Promise.resolve(row === null ? [] : [row]);
};

describe('aiState', () => {
  it('is on with the provider of the region of the company', async () => {
    expect(await aiState(company({ region: 'eu', ai_enabled: true }), 'org', providers)).toEqual({ availability: 'on', provider: fake });
  });
  it('company_off wins over the configuration; anything but exactly true is off (fail closed)', async () => {
    for (const flag of [false, null, 'true', 1]) expect((await aiState(company({ region: 'eu', ai_enabled: flag }), 'org', providers)).availability).toBe('company_off');
    expect((await aiState(company(null), 'org', providers)).availability).toBe('company_off');
    expect((await aiState(company({ region: 'ru', ai_enabled: false }), 'org', null)).availability).toBe('company_off');
  });
  it('not_configured when the region has no provider or the module is missing', async () => {
    expect(await aiState(company({ region: 'ru', ai_enabled: true }), 'org', providers)).toEqual({ availability: 'not_configured', provider: null });
    expect((await aiState(company({ region: 'eu', ai_enabled: true }), 'org', null)).availability).toBe('not_configured');
    expect((await aiState(company({ region: 7, ai_enabled: true }), 'org', providers)).availability).toBe('not_configured');
  });
});
