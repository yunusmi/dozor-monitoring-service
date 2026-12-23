import { createHash, randomBytes } from 'node:crypto';
import { format, inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { signWebhook, verifyWebhook, webhookSecretProblem } from '../hmac/index.ts';
import { MAX_STATUS_WEBHOOK_SECRETS, parseKeyring, STATUS_WEBHOOK_SECRET_PREFIX, statusWebhookSecret, statusWebhookSecrets } from './index.ts';

const material = (): string => randomBytes(32).toString('base64');
const REF = {
  orgId: '01890000-0000-7000-8000-000000000001',
  pageId: '01890000-0000-7000-8000-000000000002',
  subscriberId: '01890000-0000-7000-8000-000000000003',
  confirmIssuedAtMs: 1_798_000_000_000,
};

describe('status webhook secret (T-381)', () => {
  it('a known answer: the derivation is part of what receivers keep', () => {
    const fixed = parseKeyring(`k1:active:${createHash('sha256').update('dozor test fixture').digest('base64')}`);
    const secret = statusWebhookSecret(fixed, REF).expose();
    // computed outside this package (HKDF subkey, HMAC over the length-prefixed fields, the issue time 8 bytes big endian)
    expect(secret).toBe('dz_swsec_5Rnbu7021yrw9Y8xP1DtwV2e2ZA78_T-xTbjjryM12k');
    // stable: the same ids and time give the same secret every time
    expect(statusWebhookSecret(fixed, REF).expose()).toBe(secret);
  });

  it('one secret per subscriber, page, company and confirming request (review I-2: a new subscription, a new secret); usable by signWebhook', () => {
    const keyring = parseKeyring(`k1:active:${material()}`);
    const seen = new Set([
      statusWebhookSecret(keyring, REF).expose(),
      statusWebhookSecret(keyring, { ...REF, subscriberId: '01890000-0000-7000-8000-000000000004' }).expose(),
      statusWebhookSecret(keyring, { ...REF, pageId: '01890000-0000-7000-8000-000000000004' }).expose(),
      statusWebhookSecret(keyring, { ...REF, orgId: '01890000-0000-7000-8000-000000000004' }).expose(),
      statusWebhookSecret(keyring, { ...REF, confirmIssuedAtMs: REF.confirmIssuedAtMs + 1 }).expose(),
    ]);
    expect(seen.size).toBe(5);
    const secret = statusWebhookSecret(keyring, REF);
    expect(webhookSecretProblem(secret.expose())).toBeNull();
    expect(secret.expose().startsWith(STATUS_WEBHOOK_SECRET_PREFIX)).toBe(true);
  });

  it('another keyring key gives another secret; a secret never shows in logs', () => {
    const a = parseKeyring(`k1:active:${material()}`);
    const b = parseKeyring(`k1:active:${material()}`);
    expect(statusWebhookSecret(a, REF).expose()).not.toBe(statusWebhookSecret(b, REF).expose());
    const secret = statusWebhookSecret(a, REF);
    expect(format('%o', secret)).not.toContain(secret.expose());
    expect(inspect(secret)).not.toContain(secret.expose());
    expect(JSON.stringify({ secret })).not.toContain(secret.expose());
  });

  it('signing secrets: the active key first, then the others; a receiver with the secret of an old key still verifies', () => {
    const old = material();
    const before = parseKeyring(`k1:active:${old}`);
    const kept = statusWebhookSecret(before, REF);
    const after = parseKeyring(`k1:decrypt:${old},k2:active:${material()}`);
    const secrets = statusWebhookSecrets(after, REF);
    expect(secrets.map((s) => s.expose())).toEqual([statusWebhookSecret(after, REF).expose(), kept.expose()]);
    const canonical = `dozor-webhook-v1\n1700000000\ndozor-1\n{"v":1}`;
    const header = signWebhook(canonical, secrets);
    expect(verifyWebhook({ header, canonical, secrets: [kept], nowSec: 1_700_000_000, toleranceSec: 300 })).toBe(true);
    // once the old key is gone, that receiver no longer verifies
    const removed = parseKeyring(`k2:active:${material()}`);
    const header2 = signWebhook(canonical, statusWebhookSecrets(removed, REF));
    expect(verifyWebhook({ header: header2, canonical, secrets: [kept], nowSec: 1_700_000_000, toleranceSec: 300 })).toBe(false);
  });

  it('at most MAX_STATUS_WEBHOOK_SECRETS secrets, the active one always among them', () => {
    const entries = Array.from({ length: 7 }, (_, i) => `k${String(i)}:${i === 5 ? 'active' : 'decrypt'}:${material()}`).join(',');
    const keyring = parseKeyring(entries);
    const secrets = statusWebhookSecrets(keyring, REF);
    expect(secrets).toHaveLength(MAX_STATUS_WEBHOOK_SECRETS);
    expect(secrets[0]?.expose()).toBe(statusWebhookSecret(keyring, REF).expose());
    expect(() => signWebhook('dozor-webhook-v1\n1\nd\n{}', secrets)).not.toThrow();
  });

  it('ids that are not UUIDs and issue times that are not positive safe integers are refused', () => {
    const keyring = parseKeyring(`k1:active:${material()}`);
    for (const bad of ['', 'x', '01890000-0000-7000-8000-00000000000', `${REF.orgId} `]) {
      expect(() => statusWebhookSecret(keyring, { ...REF, subscriberId: bad })).toThrow(TypeError);
      expect(() => statusWebhookSecrets(keyring, { ...REF, orgId: bad })).toThrow(TypeError);
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => statusWebhookSecret(keyring, { ...REF, confirmIssuedAtMs: bad })).toThrow(TypeError);
      expect(() => statusWebhookSecrets(keyring, { ...REF, confirmIssuedAtMs: bad })).toThrow(TypeError);
    }
  });
});
