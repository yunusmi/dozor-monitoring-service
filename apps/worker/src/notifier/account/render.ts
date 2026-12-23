// Texts of the account notices (T-427): Russian first, English for `en`. Plain text. The company and person names go into the body only,
// never into a header, and on one line: a name written with line breaks cannot add lines of its own to the letter.
// The texts of ownership_email and telegram_moved_email are the owner's answers to Q-135 and Q-136 (T-427 brief).
import type { AccountLocale } from './payload.ts';

/** Longest name put into a letter (users.name allows 120 characters; a company name is cut at the same length). */
export const NAME_MAX = 120;

/**
 * A name as one line: bidi controls (U+202A-U+202E, U+2066-U+2069) and zero-width or format characters (U+200B-U+200F, U+2060, U+FEFF)
 * are removed, control characters and line or paragraph separators become one space, the ends are trimmed and the length is cut at
 * NAME_MAX characters (code points). Null when nothing is left.
 */
export function oneLine(value: string | null): string | null {
  if (value === null) return null;
  // bidi controls and zero-width or format characters are removed: a name must not reorder or hide text of the security letter
  const flat = value
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .trim();
  if (flat === '') return null;
  return [...flat].slice(0, NAME_MAX).join('').trim();
}

export interface OwnershipFacts {
  readonly recipient: 'previous_owner' | 'new_owner';
  readonly locale: AccountLocale;
  /** The name of the company now. */
  readonly company: string;
  /** How the other side of the transfer is named in the letter (its name, else its address); null: not a member any more. */
  readonly other: string | null;
}

export interface Letter {
  readonly subject: string;
  readonly text: string;
}

const OWNERSHIP_SUBJECT: Readonly<Record<AccountLocale, string>> = { ru: 'Передача владения компанией', en: 'Company ownership transferred' };

export function renderOwnershipMail(facts: OwnershipFacts): Letter {
  const { company, other } = facts;
  const ru = facts.locale === 'ru';
  let text: string;
  if (facts.recipient === 'previous_owner') {
    text = ru
      ? `Вы передали владение компанией «${company}» ${other === null ? 'другому участнику' : `пользователю ${other}`}. Теперь вы админ. Если это были не вы — смените пароль и свяжитесь с новым владельцем.`
      : `You transferred the ownership of "${company}" to ${other ?? 'another member'}. You are an admin now. If this was not you, change your password and contact the new owner.`;
  } else {
    text = ru
      ? `${other === null ? 'Бывший владелец передал' : `${other} передал(а)`} вам владение компанией «${company}». Теперь вы владелец.`
      : `${other ?? 'The former owner'} transferred the ownership of "${company}" to you. You are the owner now.`;
  }
  return { subject: OWNERSHIP_SUBJECT[facts.locale], text };
}

/** No Telegram id and no other account: the letter says only that the link moved. */
export function renderTelegramMovedMail(locale: AccountLocale): Letter {
  return locale === 'ru'
    ? {
        subject: 'Telegram отключён от аккаунта Dozor',
        text: 'Telegram отключён от вашего аккаунта Dozor: его привязали к другому аккаунту. Если это были не вы — войдите в Dozor и привяжите Telegram заново.',
      }
    : {
        subject: 'Telegram disconnected from your Dozor account',
        text: 'Telegram was disconnected from your Dozor account: it was linked to another account. If this was not you, sign in to Dozor and link Telegram again.',
      };
}
