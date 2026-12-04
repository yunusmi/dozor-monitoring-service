import { secretHeaderIssues } from '@dozor/checkers/cloud';
import { describe, expect, it } from 'vitest';
// The API decides at save time which secret values a header can carry; the cloud runner must send by the very same rule.
import { SECRET_IN_HEADER as API_SECRET_IN_HEADER, unusableInHeader } from '../../../api/src/modules/secrets/header-rule.ts';
import { CLOUD_NETWORK, CLOUD_POLICY, httpRules, maxStateGapMs, SECRET_IN_HEADER } from './rules.ts';

describe('cloud rules', () => {
  it('sends secrets in headers by the rule of the API (Q-53)', () => {
    expect(SECRET_IN_HEADER).toBe(API_SECRET_IN_HEADER);
    for (const value of ['token', 'token\n', 'token\r\n', 'two\nlines', 'ü', 'тест']) {
      expect(secretHeaderIssues(value, 'Bearer ', SECRET_IN_HEADER).length > 0).toBe(unusableInHeader(value, 'Bearer '));
    }
  });

  it('probes public addresses only, by host name over https, and hides names of forbidden addresses', () => {
    expect(CLOUD_POLICY).toEqual({ addresses: { kind: 'public_only' }, denyCidrs: [], ports: 'any' });
    expect(CLOUD_NETWORK).toMatchObject({ urlVia: 'cloud', hideForbiddenNames: true });
    expect(httpRules('cloud')).toMatchObject({ url: { via: 'cloud' }, previewMaxChars: 0, redirects: { allowDowngrade: false } });
    expect(Object.isFrozen(CLOUD_NETWORK.policy)).toBe(true);
  });

  it('keeps the state of a run for three intervals plus the timeout, at most a day', () => {
    expect(maxStateGapMs(30, 5000)).toBe(95_000);
    expect(maxStateGapMs(86_400, 5000)).toBe(86_400_000);
  });
});
