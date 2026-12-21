import { describe, expect, it } from 'vitest';
import { ChangePasswordRequest, endpoints, mePasswordChange, meMfaBackupCodes, meMfaDisable, meSessionsRevokeOthers, PairingCode, SecondFactorProof } from './index.ts';

describe('account endpoints that were served before they were in the contract (T-162)', () => {
  it('a second-factor change is proved by a code or a backup code, exactly one', () => {
    expect(SecondFactorProof.safeParse({ code: '123456' }).success).toBe(true);
    expect(SecondFactorProof.safeParse({ backup_code: 'abcd-efgh' }).success).toBe(true);
    expect(SecondFactorProof.safeParse({ code: '123456', backup_code: 'abcd-efgh' }).success).toBe(false);
    expect(SecondFactorProof.safeParse({}).success).toBe(false);
    expect(SecondFactorProof.safeParse({ code: '12345' }).success).toBe(false);
    expect(SecondFactorProof.safeParse({ backup_code: 'abc' }).success).toBe(false);
    expect(SecondFactorProof.safeParse({ backup_code: 'x'.repeat(33) }).success).toBe(false);
  });
  it('a password change needs the current password and a new one of 12 characters', () => {
    const ok = (body: Record<string, unknown>) => ChangePasswordRequest.safeParse(body).success;
    expect(ok({ current_password: 'old', password: 'x'.repeat(12) })).toBe(true);
    expect(ok({ current_password: 'old', password: 'x'.repeat(11) })).toBe(false);
    expect(ok({ current_password: '', password: 'x'.repeat(12) })).toBe(false);
    expect(ok({ password: 'x'.repeat(12) })).toBe(false);
    expect(ok({ current_password: 'old', password: 'x'.repeat(12), extra: 1 })).toBe(false);
  });
  it('the pairing code says until when it works; an answer without it still parses', () => {
    expect(PairingCode.safeParse({ qr_payload: 'dozor://pair?code=x', expires_at: '2026-12-05T10:10:00Z' }).success).toBe(true);
    expect(PairingCode.safeParse({ qr_payload: 'dozor://pair?code=x' }).success).toBe(true);
    expect(PairingCode.safeParse({ qr_payload: 'dozor://pair?code=x', expires_at: 'soon' }).success).toBe(false);
  });
  it('the four descriptors are listed, are account endpoints and never store a response with codes', () => {
    const ids = endpoints.map((e) => e.id);
    for (const e of [meSessionsRevokeOthers, mePasswordChange, meMfaBackupCodes, meMfaDisable]) {
      expect(ids).toContain(e.id);
      expect(e.minRole).toBe('user');
      expect(e.audited).toBe(true);
    }
    expect(meMfaBackupCodes.storeResponse).toBe(false);
    expect(meSessionsRevokeOthers.method).toBe('DELETE');
  });
});

describe('personal notification rules (T-311, T-332)', () => {
  it('name the personal-settings action of core (reach self, not leaving): a limited member passes, a viewer is the lowest role', async () => {
    const { actionReach } = await import('@dozor/core/config');
    const { meNotificationRulesGet, meNotificationRulesPut } = await import('./index.ts');
    for (const e of [meNotificationRulesGet, meNotificationRulesPut]) {
      expect(e.action).toBe('me.settings');
      expect(actionReach(e.action ?? '')).toBe('self');
      expect(e.minRole).toBe('viewer');
    }
  });
});

describe('me.telegram.link (T-302)', () => {
  it('is an account endpoint that never stores its answer (the code links any Telegram account until it is used)', async () => {
    const { meTelegramLink, TelegramLink } = await import('./index.ts');
    expect(meTelegramLink).toMatchObject({ method: 'POST', path: '/api/v1/me/telegram/link', minRole: 'user', status: 200, storeResponse: false, audited: true });
    expect(endpoints.map((e) => e.id)).toContain('me.telegram.link');
    const url = `https://t.me/dozor_bot?start=${'A'.repeat(60)}`;
    expect(TelegramLink.safeParse({ url, expires_at: '2026-12-15T10:10:00Z' }).success).toBe(true);
    expect(TelegramLink.safeParse({ url }).success).toBe(false);
    expect(TelegramLink.safeParse({ url: '', expires_at: '2026-12-15T10:10:00Z' }).success).toBe(false);
  });
});

describe('me.orgs.list (T-374, Q-46)', () => {
  const ORG = '0193b3a0-0000-7000-8000-000000000001';
  const ENV = '0193b3a0-0000-7000-8000-000000000002';
  const company = (over: Record<string, unknown> = {}) => ({
    id: ORG,
    name: 'Acme',
    slug: 'acme',
    timezone: 'Europe/Moscow',
    role: 'owner',
    env_scope: null,
    environments: [{ id: ENV, key: 'production', name: 'Production' }],
    ...over,
  });

  it('is an account route (no company named, no X-Dozor-Org), read-only and listed', async () => {
    const { meOrgsList } = await import('./index.ts');
    expect(meOrgsList).toMatchObject({ method: 'GET', path: '/api/v1/me/orgs', minRole: 'user', action: null, idempotent: false, audited: false });
    expect(endpoints.map((e) => e.id)).toContain('me.orgs.list');
  });

  it('answers the companies with role, env_scope and environments; an account without a company gets an empty list', async () => {
    const { MeOrgsResponse } = await import('./index.ts');
    expect(MeOrgsResponse.safeParse({ items: [], truncated: false }).success).toBe(true);
    expect(MeOrgsResponse.safeParse({ items: [company()], truncated: false }).success).toBe(true);
    expect(MeOrgsResponse.safeParse({ items: [company({ role: 'viewer', env_scope: [ENV] })], truncated: false }).success).toBe(true);
    expect(MeOrgsResponse.safeParse({ items: [company({ role: 'viewer', env_scope: [], environments: [] })], truncated: false }).success).toBe(true);
  });

  it('refuses an answer the web could misread: unknown role, missing env_scope, a missing field, a bad environment', async () => {
    const { MeOrgsResponse } = await import('./index.ts');
    const bad = (over: Record<string, unknown>) => MeOrgsResponse.safeParse({ items: [company(over)], truncated: false }).success;
    expect(bad({ role: 'superuser' })).toBe(false);
    expect(bad({ env_scope: undefined })).toBe(false);
    expect(bad({ env_scope: ['not-a-uuid'] })).toBe(false);
    expect(bad({ slug: undefined })).toBe(false);
    expect(bad({ timezone: 'Mars/Olympus' })).toBe(false);
    expect(bad({ environments: [{ id: ENV, key: 'Production', name: 'Production' }] })).toBe(false);
    expect(bad({ environments: [{ id: ENV, key: 'production' }] })).toBe(false);
    expect(MeOrgsResponse.safeParse([company()]).success).toBe(false);
    // truncated is always said, true or false
    expect(MeOrgsResponse.safeParse({ items: [company()] }).success).toBe(false);
    expect(MeOrgsResponse.safeParse({ items: [company()], truncated: 'no' }).success).toBe(false);
  });

  it('is bounded: at most MAX_ME_ORGS companies and LIMITS.environments environments each', async () => {
    const { MAX_ME_ORGS, MeOrgsResponse } = await import('./index.ts');
    const { LIMITS } = await import('../common/index.ts');
    expect(MeOrgsResponse.safeParse({ items: Array.from({ length: MAX_ME_ORGS }, () => company()), truncated: true }).success).toBe(true);
    expect(MeOrgsResponse.safeParse({ items: Array.from({ length: MAX_ME_ORGS + 1 }, () => company()), truncated: true }).success).toBe(false);
    const envs = (n: number) => Array.from({ length: n }, () => ({ id: ENV, key: 'production', name: 'Production' }));
    expect(MeOrgsResponse.safeParse({ items: [company({ environments: envs(LIMITS.environments) })], truncated: false }).success).toBe(true);
    expect(MeOrgsResponse.safeParse({ items: [company({ environments: envs(LIMITS.environments + 1) })], truncated: false }).success).toBe(false);
  });
});

describe('X1 / M5 personal settings (T-392)', () => {
  const RULE = { severity: 'critical', steps: [{ channel: 'push', delay_s: 0 }], quiet_hours: null, only_on_shift: false };

  it('the recovery switch is optional both ways: an old client and an old server still parse, garbage does not', async () => {
    const { UserRulesBody, UserRulesResponse } = await import('./index.ts');
    expect(UserRulesBody.safeParse({ rules: [RULE] }).success).toBe(true);
    expect(UserRulesBody.safeParse({ rules: [RULE], recovery: false }).success).toBe(true);
    expect(UserRulesBody.safeParse({ rules: [], recovery: true }).success).toBe(true);
    expect(UserRulesBody.safeParse({ rules: [RULE], recovery: 'false' }).success).toBe(false);
    expect(UserRulesBody.safeParse({ rules: [RULE], recovery: null }).success).toBe(false);
    expect(UserRulesBody.safeParse({ rules: [RULE], recovery: 0 }).success).toBe(false);
    // still a strict body: an unknown key is refused
    expect(UserRulesBody.safeParse({ rules: [RULE], recovery: true, digest: true }).success).toBe(false);
    expect(UserRulesResponse.safeParse({ rules: [RULE] }).success).toBe(true);
    const answer = UserRulesResponse.safeParse({ rules: [RULE], recovery: false });
    expect(answer.success && answer.data.recovery).toBe(false);
    expect(UserRulesResponse.safeParse({ rules: [RULE], recovery: 'off' }).success).toBe(false);
  });

  it('the limits of Q-52 are inside what the schemas take', async () => {
    const { PERSONAL_RULE_LIMITS, UserRulesBody } = await import('./index.ts');
    expect(PERSONAL_RULE_LIMITS).toEqual({ maxSteps: 10, maxDelayS: 3600 });
    expect(Object.isFrozen(PERSONAL_RULE_LIMITS)).toBe(true);
    const steps = Array.from({ length: PERSONAL_RULE_LIMITS.maxSteps }, () => ({ channel: 'email', delay_s: PERSONAL_RULE_LIMITS.maxDelayS }));
    expect(UserRulesBody.safeParse({ rules: [{ ...RULE, steps }] }).success).toBe(true);
  });

  it('GET /me/devices and DELETE /me/devices/{id} are account routes, listed, the list bounded and token free', async () => {
    const { DevicesList, MAX_ME_DEVICES, meDevicesDelete, meDevicesList } = await import('./index.ts');
    expect(meDevicesList).toMatchObject({ method: 'GET', path: '/api/v1/me/devices', minRole: 'user', action: null, audited: false });
    expect(meDevicesDelete).toMatchObject({ method: 'DELETE', path: '/api/v1/me/devices/{id}', minRole: 'user', action: null, status: 204, audited: true });
    const ids = endpoints.map((e) => e.id);
    expect(ids).toContain('me.devices.list');
    expect(ids).toContain('me.devices.delete');
    expect(meDevicesDelete.params.safeParse({ id: 'not-a-uuid' }).success).toBe(false);
    const device = { id: '0193b3a0-0000-7000-8000-000000000003', platform: 'ios', critical_allowed: true, last_seen_at: '2026-12-21T10:00:00Z' };
    expect(DevicesList.safeParse([device, { ...device, platform: 'android', last_seen_at: null }]).success).toBe(true);
    expect(DevicesList.safeParse(Array.from({ length: MAX_ME_DEVICES }, () => device)).success).toBe(true);
    expect(DevicesList.safeParse(Array.from({ length: MAX_ME_DEVICES + 1 }, () => device)).success).toBe(false);
    expect(DevicesList.safeParse([{ ...device, platform: 'blackberry' }]).success).toBe(false);
    // the token is never part of the answer: a key the schema does not know is dropped
    const parsed = DevicesList.safeParse([{ ...device, push_token: 'secret-token' }]);
    expect(parsed.success && JSON.stringify(parsed.data)).not.toContain('secret-token');
  });
});
