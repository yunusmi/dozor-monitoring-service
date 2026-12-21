// Company-required second factor (T-382; BUSINESS_LOGIC 1: 2FA "may become a mandatory policy of the company"; org_settings.mfa_required).
// The owner switches it on X2 (PATCH /orgs/{org} `mfa_required`, core `org.mfa_policy`); the change is in the audit entry of the
// company. What switching it ON demands of the owner is an open product point, so the module is given the rule explicitly (module.ts).

/**
 * OPEN product point (T-382): what the owner who switches the requirement ON must have.
 *   - `own_second_factor`: their own second factor first (409 `invalid_state` on `body.mfa_required` otherwise), as the usual services do:
 *     an owner without it would shut themselves out of the company with the same click.
 *   - `none`: no condition; the owner then sets up their own second factor like every other member.
 * Switching it OFF never needs anything but the right (`org.mfa_policy`).
 */
export type MfaSwitchRule = 'own_second_factor' | 'none';
export const MFA_SWITCH_RULES: readonly MfaSwitchRule[] = ['own_second_factor', 'none'];

export const MFA_SWITCH = Symbol('dozor.orgs.mfa-switch');

/** The refusal of a switch-on, or null when the rule lets it through. Pure: the caller read whether the owner has a second factor. */
export function mfaSwitchRefusal(rule: MfaSwitchRule, turningOn: boolean, ownSecondFactor: boolean): 'own_second_factor_missing' | null {
  if (!turningOn) return null;
  if (rule === 'none') return null;
  return ownSecondFactor ? null : 'own_second_factor_missing';
}
