/**
 * T-382: a company that requires two-factor authentication answers a member without it with 403 `mfa_required` on every company route
 * (the session stays valid; account routes such as /me and /me/mfa keep working). The client (ApiClient `onSecondFactorRequired`) raises
 * this notice and the app sends the person to the 2FA setup; the shell shows the notice there.
 *
 * No loop and no lost session: the setup page is an account page, its own calls never answer `mfa_required`; calls of the shell that
 * still hit the company while it is open (badges, polls) raise the notice again, which changes nothing and navigates nowhere (the app
 * is already there). Leaving the setup page clears it: the next refused company call raises it and sends the person back.
 */

/** The 2FA setup of the auth feature (A3, `features/auth/feature.ts`). */
export const SECOND_FACTOR_SETUP_PATH = '/settings/security';

export class SecondFactorNotice {
  #raised = false;
  readonly #listeners = new Set<() => void>();

  /** Whether a company refused the person for a missing second factor since the notice was last cleared. */
  readonly isRaised = (): boolean => this.#raised;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  raise(): void {
    if (this.#raised) return;
    this.#raised = true;
    this.#emit();
  }

  clear(): void {
    if (!this.#raised) return;
    this.#raised = false;
    this.#emit();
  }

  #emit(): void {
    for (const listener of [...this.#listeners]) listener();
  }
}

/** Where the app goes when a company refuses the person: the setup, unless it is open already (no navigation, so no loop). */
export function secondFactorTarget(pathname: string): string | null {
  return pathname === SECOND_FACTOR_SETUP_PATH ? null : SECOND_FACTOR_SETUP_PATH;
}
