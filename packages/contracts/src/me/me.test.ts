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
