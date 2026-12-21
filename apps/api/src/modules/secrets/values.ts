// What a value must be to be saved under a secret: storable at all (plaintextProblem of @dozor/crypto), of the form of its type
// (login, CA), and usable where the secret is already used (an HTTP header of a check, the signature of a webhook channel, the bot token
// of a telegram channel). Every
// rule runs before anything is written. A problem names the rule, never the value.
import type { SECRET_TYPES } from '@dozor/contracts/secrets';
import { parseLoginSecret } from '@dozor/contracts/common';
import { plaintextProblem } from '@dozor/crypto/envelope';
import { webhookSecretProblem } from '@dozor/crypto/hmac';
import { ApiError } from '../../app/index.ts';
import { BOT_TOKEN } from '../alerting/telegram.ts';
import { readCaBundle } from './ca.ts';
import { unusableInHeader } from './header-rule.ts';

export type SecretType = (typeof SECRET_TYPES)[number];

/** A header of an HTTP check that sends the secret: `{k, secret, prefix?}` of its config. */
export interface HeaderUse {
  readonly checkId: string;
  readonly prefix: string;
}

/** Where the secret is used in a way that limits its value. */
export interface ValueUsage {
  readonly headers: readonly HeaderUse[];
  /** Webhook channels that sign with the secret (`hmac_secret`). See `channelUses` of usage.ts. */
  readonly webhooks: number;
  /** Telegram channels whose company bot the secret is (`bot_token`, T-370). See `channelUses` of usage.ts. */
  readonly telegrams: number;
}

export const NO_USAGE: ValueUsage = Object.freeze({ headers: Object.freeze([]), webhooks: 0, telegrams: 0 });

export type ValueProblem = 'not_storable' | 'login_format' | 'ca_invalid' | 'header_unusable' | 'webhook_unusable' | 'bot_token_unusable';

export type CheckedValue = { readonly ok: true; readonly caExpiresAt: Date | null } | { readonly ok: false; readonly problem: ValueProblem };

/** All rules for one value, in the order of their cost; the first problem is the answer. */
export function checkValue(type: SecretType, value: string, usage: ValueUsage): CheckedValue {
  if (plaintextProblem(value) !== null) return { ok: false, problem: 'not_storable' };
  let caExpiresAt: Date | null = null;
  if (type === 'login' && parseLoginSecret(value) === null) return { ok: false, problem: 'login_format' };
  if (type === 'ca_cert') {
    const reading = readCaBundle(value);
    if (!reading.ok) return { ok: false, problem: 'ca_invalid' };
    caExpiresAt = reading.expiresAt;
  }
  if (usage.headers.some((use) => unusableInHeader(value, use.prefix))) return { ok: false, problem: 'header_unusable' };
  if (usage.webhooks > 0 && webhookSecretProblem(value) !== null) return { ok: false, problem: 'webhook_unusable' };
  // The rule the channels API applies when it saves the reference (alerting channels.ts assertBotTokensUsable), T-370.
  if (usage.telegrams > 0 && !BOT_TOKEN.test(value)) return { ok: false, problem: 'bot_token_unusable' };
  return { ok: true, caExpiresAt };
}

const MESSAGES: Readonly<Record<ValueProblem, string>> = {
  not_storable: 'the value cannot be stored: invalid text or too large',
  login_format: 'a login secret is username:password (no colon in the user name, both parts not empty)',
  ca_invalid: 'a CA secret is one or more PEM certificates and nothing else',
  header_unusable: 'a check sends this secret in an HTTP header, and the value cannot be a header value (one line of printable latin-1)',
  webhook_unusable: 'a webhook channel signs with this secret: it needs 16..256 bytes of text',
  bot_token_unusable: 'a telegram channel uses this secret as its bot token: it needs the form 123456:ABC... (BotFather)',
};

/** The error of a problem, about the given field of the request. The message never carries the value. */
export function valueError(problem: ValueProblem, field: string): ApiError {
  return new ApiError('validation_failed', MESSAGES[problem], { field });
}
