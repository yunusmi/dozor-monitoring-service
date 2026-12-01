// Webhook signing input. The HMAC itself lives in packages/crypto; here is only what gets signed and the replay check.

export const WEBHOOK_SIGNATURE_VERSION = 'dozor-webhook-v1';

export type CanonicalResult =
  | { readonly ok: true; readonly canonical: string }
  | { readonly ok: false; readonly reason: 'bad_timestamp' | 'bad_delivery_id' };

/**
 * Canonical string: version, timestamp (integer seconds), delivery id and the raw body, joined with LF.
 * The body goes last, so LF inside it cannot shift the other fields; the delivery id is limited to
 * a safe alphabet for the same reason.
 */
export function webhookCanonicalString(input: { timestampSec: number; deliveryId: string; body: string }): CanonicalResult {
  if (!Number.isSafeInteger(input.timestampSec) || input.timestampSec < 0) return { ok: false, reason: 'bad_timestamp' };
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(input.deliveryId)) return { ok: false, reason: 'bad_delivery_id' };
  return {
    ok: true,
    canonical: `${WEBHOOK_SIGNATURE_VERSION}\n${input.timestampSec}\n${input.deliveryId}\n${input.body}`,
  };
}

export type ReplayCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'malformed' | 'too_old' | 'too_far_in_future' };

/** Accepts a timestamp within +-toleranceSec of now (the replay window). All three numbers must be finite and the tolerance positive. */
export function checkReplayWindow(timestampSec: number, nowSec: number, toleranceSec: number): ReplayCheck {
  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0) return { ok: false, reason: 'malformed' };
  if (!Number.isFinite(nowSec) || !Number.isFinite(toleranceSec) || toleranceSec <= 0) return { ok: false, reason: 'malformed' };
  const age = nowSec - timestampSec;
  if (age > toleranceSec) return { ok: false, reason: 'too_old' };
  if (-age > toleranceSec) return { ok: false, reason: 'too_far_in_future' };
  return { ok: true };
}
