// Email and password rules for registration (README "Формы и валидация", BUSINESS_LOGIC 1).
// The leaked-password check is a separate step (open question Q-12) and is not part of this module.

export const PASSWORD_MIN_LENGTH = 12;
// Defensive bound for hashing cost; the spec sets only a minimum.
export const PASSWORD_MAX_LENGTH = 256;
// Mask from README. 254 is the practical address limit and keeps matching bounded on huge input.
export const EMAIL_MAX_LENGTH = 254;
const EMAIL_MASK = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmail(email: string): boolean {
  const e = email.trim();
  return e.length <= EMAIL_MAX_LENGTH && EMAIL_MASK.test(e);
}

export type PasswordError = 'password_too_short' | 'password_too_long' | 'password_equals_email';

/** Length is counted in code points: one emoji or one letter outside the BMP is one character. */
export function passwordLength(password: string): number {
  let n = 0;
  for (const _ of password) n++;
  return n;
}

export function validatePassword(password: string, email: string): readonly PasswordError[] {
  const errors: PasswordError[] = [];
  const len = passwordLength(password);
  if (len < PASSWORD_MIN_LENGTH) errors.push('password_too_short');
  if (len > PASSWORD_MAX_LENGTH) errors.push('password_too_long');
  if (password.trim().toLowerCase() === email.trim().toLowerCase() && password.trim() !== '') {
    errors.push('password_equals_email');
  }
  return errors;
}

export type StrengthSegments = 0 | 1 | 2 | 3 | 4;

export interface PasswordStrength {
  /** Filled segments of the 4-segment meter. */
  readonly segments: StrengthSegments;
  /** i18n key of the label. */
  readonly labelKey: 'password.strength.empty' | 'password.strength.weak' | 'password.strength.fair' | 'password.strength.good' | 'password.strength.strong';
}

const LABELS: readonly PasswordStrength['labelKey'][] = [
  'password.strength.empty',
  'password.strength.weak',
  'password.strength.fair',
  'password.strength.good',
  'password.strength.strong',
];

function characterClasses(chars: readonly string[]): number {
  let lower = false;
  let upper = false;
  let digit = false;
  let other = false;
  for (const ch of chars) {
    if (ch >= 'a' && ch <= 'z') lower = true;
    else if (ch >= 'A' && ch <= 'Z') upper = true;
    else if (ch >= '0' && ch <= '9') digit = true;
    else if (ch.toLowerCase() !== ch.toUpperCase()) {
      // Letters of other alphabets count as a lower/upper pair, not as "other".
      if (ch === ch.toLowerCase()) lower = true;
      else upper = true;
    } else other = true;
  }
  return Number(lower) + Number(upper) + Number(digit) + Number(other);
}

/**
 * Segments: 0 empty; 1 shorter than the minimum or equal to the email; 2 long enough but monotonous
 * (one character class or fewer than 4 distinct characters); 3 long enough and mixed; 4 at least 16 characters,
 * 3 classes and 8 distinct characters.
 */
export function passwordStrength(password: string, email: string): PasswordStrength {
  const chars = [...password];
  let segments: StrengthSegments;
  if (chars.length === 0) segments = 0;
  else if (chars.length < PASSWORD_MIN_LENGTH || validatePassword(password, email).includes('password_equals_email')) {
    segments = 1;
  } else {
    const classes = characterClasses(chars);
    const distinct = new Set(chars).size;
    if (classes < 2 || distinct < 4) segments = 2;
    else if (chars.length >= 16 && classes >= 3 && distinct >= 8) segments = 4;
    else segments = 3;
  }
  return { segments, labelKey: LABELS[segments] ?? 'password.strength.empty' };
}

/** The submit button is enabled only when the email mask passes and the password has no errors. */
export function canSubmitRegistration(email: string, password: string): boolean {
  return isValidEmail(email) && validatePassword(password, email).length === 0;
}
