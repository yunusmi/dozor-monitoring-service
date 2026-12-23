// The shares of the one SMTP mailer of the API process (T-446, moved here from mailer.ts and alerting/channel-test.ts by T-450): the
// number of its concurrent sends, the table of the senders that hold a share of them, and the readers of the share variables that
// have no settings file of their own. Pure: no Nest, no mailer, no checker code, so the settings of every sender may import it.
//
//   share                          variable                      default   read by
//   sign-in, unconfirmed addresses AUTH_MAIL_UNCONFIRMED_SLOTS   2         auth/settings.ts (MAIL_LIMITS.slots)
//   sign-in, accounts              AUTH_MAIL_ACCOUNT_SLOTS       4         auth/settings.ts (MAIL_LIMITS.slots)
//   status page subscriptions      STATUS_MAIL_SLOTS             1         public/settings.ts (SUBSCRIPTION_MAIL_LIMITS)
//   alerting channel tests         CHANNEL_TEST_MAIL_SLOTS       1         here (`channelTestMailSlotsFromEnv`)
//
// Together at most PROCESS_MAILER_SLOTS (`checkProcessMailerShares`): the public and the alerting modules refuse to start otherwise.

/**
 * The concurrent sends of the one mailer of the process (`maxConcurrentSends` of mailer.ts `mailerConfig`): the only definition of the
 * number (auth/settings.ts, public/settings.ts and mailer.ts import it). Every sender of the API holds a share of them (the table above).
 */
export const PROCESS_MAILER_SLOTS = 8;

/** One share of the process mailer: the variable that sets it (named in a refusal, never its value) and its sends. */
export interface MailerShare {
  readonly variable: string;
  readonly slots: number;
}

/**
 * Throws unless every share is a whole number of at least 1 and the shares together fit in the PROCESS_MAILER_SLOTS of the mailer
 * (NaN, a fraction or 0 never passes; no shares at all is refused too). A sum over the mailer would let one sender make @dozor/mailer
 * refuse the mail of another as `busy`. The message names the variables only.
 */
export function checkMailerShares(shares: readonly MailerShare[]): void {
  const total = shares.reduce((sum, share) => sum + share.slots, 0);
  if (shares.length > 0 && shares.every((share) => Number.isSafeInteger(share.slots) && share.slots >= 1) && total <= PROCESS_MAILER_SLOTS) return;
  const names = shares.map((share) => share.variable);
  const listed = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}` : (names[0] ?? 'the mail shares');
  throw new TypeError(`${listed}: together at most ${PROCESS_MAILER_SLOTS}, the sends of the mailer`);
}

/** The four shares of the process (the table above), as their settings give them. */
export interface ProcessMailerShares {
  readonly unconfirmed: number;
  readonly account: number;
  readonly status: number;
  readonly channelTest: number;
}

/** `checkMailerShares` over the table of the process: the message names the four variables, never a value. */
export function checkProcessMailerShares(shares: ProcessMailerShares): void {
  checkMailerShares([
    { variable: 'STATUS_MAIL_SLOTS', slots: shares.status },
    { variable: 'AUTH_MAIL_UNCONFIRMED_SLOTS', slots: shares.unconfirmed },
    { variable: 'AUTH_MAIL_ACCOUNT_SLOTS', slots: shares.account },
    { variable: 'CHANNEL_TEST_MAIL_SLOTS', slots: shares.channelTest },
  ]);
}

/**
 * T-446 PLACEHOLDER (open, like the other limits; Q-72): the share of alerting channel tests (alerting/channel-test.ts
 * CHANNEL_TEST_MAIL): `slots` test letters at most are being sent at once, CHANNEL_TEST_MAIL_SLOTS from 1 to `maxSlots`.
 */
export const CHANNEL_TEST_MAIL_SHARE = Object.freeze({ slots: 1, maxSlots: PROCESS_MAILER_SLOTS / 2 });

/**
 * CHANNEL_TEST_MAIL_SLOTS (PROVISIONAL name, Q-24, like the other mail shares): a whole number from 1 to CHANNEL_TEST_MAIL_SHARE.maxSlots,
 * CHANNEL_TEST_MAIL_SHARE.slots when absent or blank. Anything else (a sign, a fraction, 0, a word) refuses to start; the message names
 * the variable, never its value. The sum with the other shares is checked by the modules (alerting/module.ts, public/module.ts).
 */
export function channelTestMailSlotsFromEnv(env: Readonly<Record<string, string | undefined>>): number {
  const value = env['CHANNEL_TEST_MAIL_SLOTS'];
  if (value === undefined || value.trim() === '') return CHANNEL_TEST_MAIL_SHARE.slots;
  const text = value.trim();
  const number = /^\d{1,9}$/.test(text) ? Number(text) : Number.NaN;
  if (!(number >= 1 && number <= CHANNEL_TEST_MAIL_SHARE.maxSlots)) {
    throw new TypeError(`CHANNEL_TEST_MAIL_SLOTS: a whole number from 1 to ${CHANNEL_TEST_MAIL_SHARE.maxSlots}`);
  }
  return number;
}
