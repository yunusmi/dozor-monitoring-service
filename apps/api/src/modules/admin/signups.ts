// Recent sign-ups with their signals (stats_signup_signals of T-197) and the flags the thresholds of the admin policy give (abuse.ts).
// Read only: nothing is stored or enforced by this read; an operator marks a company with PUT .../flags/{flag}.
import type { SignupsResponse } from '@dozor/contracts/admin';
import { statsSignupSignals } from '@dozor/database/models/operator';
import type { z } from 'zod';
import type { OperatorApiScope } from '../../app/index.ts';
import { flagSignup } from './abuse.ts';
import { daysAgo, type SignupPolicy } from './policy.ts';

type SignupsAnswer = z.input<typeof SignupsResponse>;

export async function readSignups(
  scope: OperatorApiScope,
  input: { readonly cursor: string | null; readonly limit: number },
  now: Date,
  policy: SignupPolicy,
): Promise<SignupsAnswer> {
  const rows = await statsSignupSignals(scope, { since: daysAgo(now, policy.lookbackDays), firstWindowMs: policy.firstWindowMs, after: input.cursor, limit: input.limit });
  const thresholds = { companiesPerAddress: policy.companiesPerAddress, checksInFirstWindow: policy.checksInFirstWindow, refusedTargets: policy.refusedTargets };
  const last = rows.at(-1);
  return {
    items: rows.map((row) => ({
      org_id: row.orgId,
      created_at: row.createdAt.toISOString(),
      address_known: row.hasAddress,
      companies_from_address: row.companiesFromAddress,
      checks_in_first_window: row.checksInFirstWindow,
      // Refused targets are not counted anywhere yet (T-197: port scans are not in the database).
      refused_targets: null,
      flags: [...flagSignup({ companiesFromAddress: row.companiesFromAddress, checksInFirstWindow: row.checksInFirstWindow, refusedTargets: null }, thresholds)],
    })),
    next_cursor: rows.length === input.limit && last !== undefined ? last.orgId : null,
    thresholds: {
      companies_per_address: policy.companiesPerAddress,
      checks_in_first_window: policy.checksInFirstWindow,
      refused_targets: policy.refusedTargets,
      first_window_hours: policy.firstWindowMs / 3_600_000,
      lookback_days: policy.lookbackDays,
    },
  };
}
