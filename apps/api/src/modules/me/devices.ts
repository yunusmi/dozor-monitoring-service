// The push devices of the account as the contract shows them (T-392, GET /me/devices). Pure: the controller reads the rows.
import { ApiError } from '../../app/index.ts';

export interface DeviceAnswer {
  readonly id: string;
  readonly platform: 'ios' | 'android' | 'web';
  readonly critical_allowed: boolean;
  readonly last_seen_at: string | null;
}

const PLATFORMS = ['ios', 'android', 'web'] as const;
const platformOf = (value: unknown): DeviceAnswer['platform'] | null => PLATFORMS.find((p) => p === value) ?? null;

/**
 * A devices row as the contract Device. A row the CHECKs of the table should make impossible (an unknown platform, a time that is no
 * time) fails closed with 500: never a half answer, never a guess. The push token is not read here and never selected by the caller.
 */
export function deviceAnswer(row: Readonly<Record<string, unknown>>): DeviceAnswer {
  const id = row['id'];
  const platform = platformOf(row['platform']);
  const criticalAllowed = row['critical_allowed'];
  const seen = row['last_seen_at'];
  const at = seen === null || seen === undefined ? null : seen instanceof Date || typeof seen === 'string' ? new Date(seen) : new Date(Number.NaN);
  if (typeof id !== 'string' || platform === null || typeof criticalAllowed !== 'boolean' || (at !== null && !Number.isFinite(at.getTime()))) {
    throw new ApiError('internal', 'a stored device cannot be read');
  }
  return { id, platform, critical_allowed: criticalAllowed, last_seen_at: at === null ? null : at.toISOString() };
}
