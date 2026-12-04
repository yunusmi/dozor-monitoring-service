import { API_TOKEN_SCOPES } from '@dozor/contracts/common';
import { ApiTokenScope } from '@dozor/contracts/common';
import { ApiToken } from '@dozor/contracts/orgs';
import { issueToken, parseToken } from '@dozor/crypto/tokens';
import { describe, expect, it } from 'vitest';
import { buildDiff } from '../../app/index.ts';
import { apiTokenOf, grantError, normaliseEnvScope, normaliseScopes, shouldTouch, tokenAudit, tokenKindFor, tokenView, type StoredToken } from './rights.ts';

const TOKEN: StoredToken = {
  id: '0190a5b0-0000-7000-8000-0000000000aa',
  name: 'CI deploys',
  mask: 'dz_ci_••••••••7f2a',
  scopes: ['deploys:write'],
  envScope: ['0190a5b0-0000-7000-8000-0000000000bb'],
  createdBy: '0190a5b0-0000-7000-8000-0000000000cc',
  expiresAt: new Date('2027-01-01T00:00:00.000Z'),
  lastUsedAt: null,
};

describe('tokenKindFor', () => {
  it('read scopes only give a read token, config scopes a terraform token, the rest ci', () => {
    expect(tokenKindFor(['incidents:read'])).toBe('read');
    expect(tokenKindFor(['incidents:read', 'metrics:read'])).toBe('read');
    expect(tokenKindFor(['services:write', 'incidents:read'])).toBe('terraform');
    expect(tokenKindFor(['checks:write'])).toBe('terraform');
    expect(tokenKindFor(['deploys:write'])).toBe('ci');
    expect(tokenKindFor(['heartbeat:write', 'incidents:read'])).toBe('ci');
    expect(tokenKindFor([])).toBe('ci');
  });

  it('every kind issues a token the authenticator recognises', () => {
    for (const scopes of [['incidents:read'], ['checks:write'], ['deploys:write']]) {
      const issued = issueToken(tokenKindFor(scopes));
      const value = issued.token.expose();
      expect(apiTokenOf(`Bearer ${value}`)).toBe(value);
      expect(parseToken(value, 'ci', 'terraform', 'read')?.hash.equals(issued.hash)).toBe(true);
    }
  });
});

describe('apiTokenOf', () => {
  const ci = issueToken('ci').token.expose();

  it('takes a bearer value of an API token kind', () => {
    expect(apiTokenOf(`Bearer ${ci}`)).toBe(ci);
    expect(apiTokenOf(`bearer ${ci}`)).toBe(ci);
    expect(apiTokenOf(`  Bearer   ${ci} `)).toBe(ci);
  });

  it('leaves everything else to the other ways (null)', () => {
    expect(apiTokenOf(undefined)).toBeNull();
    expect(apiTokenOf(['Bearer a', 'Bearer b'])).toBeNull();
    expect(apiTokenOf('')).toBeNull();
    expect(apiTokenOf(`Basic ${ci}`)).toBeNull();
    expect(apiTokenOf(ci)).toBeNull();
    expect(apiTokenOf(`Bearer ${issueToken('access').token.expose()}`)).toBeNull();
    expect(apiTokenOf(`Bearer ${issueToken('agent').token.expose()}`)).toBeNull();
    expect(apiTokenOf(`Bearer ${ci} extra`)).toBeNull();
    expect(apiTokenOf(`Bearer ${'x'.repeat(300)}`)).toBeNull();
  });

  it('returns a malformed value with our prefix, so that it is refused and not passed on', () => {
    expect(apiTokenOf('Bearer dz_ci_short')).toBe('dz_ci_short');
    expect(apiTokenOf(`Bearer ${ci.slice(0, -1)}x`)).toBe(`${ci.slice(0, -1)}x`);
  });
});

describe('grantError', () => {
  it('maps each refusal of core to a code and a field', () => {
    expect(grantError([])).toBeNull();
    expect(grantError([{ code: 'not_allowed' }])?.code).toBe('forbidden');
    expect(grantError([{ code: 'no_scopes' }])?.field).toBe('body.scopes');
    expect(grantError([{ code: 'unknown_scope', scope: 'x' }])?.field).toBe('body.scopes');
    for (const code of ['env_scope_invalid', 'env_scope_empty', 'env_scope_unknown'] as const) {
      expect(grantError([{ code }])).toMatchObject({ code: 'validation_failed', field: 'body.env_scope' });
    }
    expect(grantError([{ code: 'expiry_in_past' }])).toMatchObject({ code: 'validation_failed', field: 'body.expires_at' });
    expect(grantError([{ code: 'expiry_invalid' }])).toMatchObject({ code: 'validation_failed', field: 'body.expires_at' });
    expect(grantError([{ code: 'now_invalid' }])?.code).toBe('internal');
  });

  it('never puts a value of the request into the message', () => {
    expect(grantError([{ code: 'unknown_scope', scope: 'evil<script>' }])?.message).not.toContain('evil');
  });
});

describe('tokenView and tokenAudit', () => {
  it('the view matches the contract and has no value or hash', () => {
    const view = tokenView(TOKEN);
    expect(ApiToken.parse(view)).toEqual(view);
    expect(view.prefix).toBe(TOKEN.mask);
    expect(Object.keys(view)).not.toContain('token');
    expect(JSON.stringify(view)).not.toMatch(/hash/i);
  });

  it('a token of every environment is shown with env_scope null', () => {
    expect(tokenView({ ...TOKEN, envScope: null, expiresAt: null }).env_scope).toBeNull();
  });

  it('the audit snapshot keeps every key through the redaction of the audit log, and no mask, hash or value', () => {
    const after = tokenAudit(TOKEN);
    const diff = buildDiff(null, after) as { after: Record<string, unknown> };
    expect(Object.keys(diff.after).sort()).toEqual(Object.keys(after).sort());
    expect(JSON.stringify(diff)).not.toContain('dz_ci_');
    expect(after).not.toHaveProperty('mask');
    expect(after).not.toHaveProperty('prefix');
  });
});

describe('normalise', () => {
  it('scopes once each, in the order of the contract', () => {
    expect(normaliseScopes(['services:write', 'checks:write', 'services:write'])).toEqual(['checks:write', 'services:write']);
    expect(normaliseScopes([...API_TOKEN_SCOPES].reverse())).toEqual([...API_TOKEN_SCOPES]);
    for (const scope of API_TOKEN_SCOPES) expect(ApiTokenScope.parse(scope)).toBe(scope);
    // The order is that of the contract list, not the alphabet (they agree today; the list decides).
    expect(normaliseScopes(['metrics:read', 'checks:write', 'deploys:write'])).toEqual(API_TOKEN_SCOPES.filter((s) => ['metrics:read', 'checks:write', 'deploys:write'].includes(s)));
  });

  it('environment ids once each in lower case; null stays null', () => {
    expect(normaliseEnvScope(null)).toBeNull();
    expect(normaliseEnvScope(['0190A5B0-0000-7000-8000-0000000000BB', '0190a5b0-0000-7000-8000-0000000000bb'])).toEqual(['0190a5b0-0000-7000-8000-0000000000bb']);
    expect(normaliseEnvScope([])).toEqual([]);
  });
});

describe('shouldTouch', () => {
  const now = new Date('2026-12-04T12:00:00.000Z');
  it('writes last_used_at at most once a minute', () => {
    expect(shouldTouch(null, now)).toBe(true);
    expect(shouldTouch(new Date(now.getTime() - 59_999), now)).toBe(false);
    expect(shouldTouch(new Date(now.getTime() - 60_000), now)).toBe(true);
  });
  it('a stored time in the future (clock step) is corrected', () => {
    expect(shouldTouch(new Date(now.getTime() + 1000), now)).toBe(true);
  });
});
