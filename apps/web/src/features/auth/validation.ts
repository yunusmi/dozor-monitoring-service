import { isApiError } from '../../app/public';
import type { AuthMessageKey } from './messages';

/** Email pattern from product README ("Формы и валидация"). */
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const EMAIL_MAX_LENGTH = 254;
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;
export const NAME_MAX_LENGTH = 120;
export const CODE_LENGTH = 6;
export const BACKUP_CODE_MIN_LENGTH = 6;
export const BACKUP_CODE_MAX_LENGTH = 32;
export const RESEND_COOLDOWN_SECONDS = 60;

export function validateEmail(raw: string): AuthMessageKey | null {
  const value = raw.trim();
  if (value === '') return 'errEmailRequired';
  if (value.length > EMAIL_MAX_LENGTH) return 'errEmailTooLong';
  if (!EMAIL_PATTERN.test(value)) return 'errEmailInvalid';
  return null;
}

export function isPasswordNotEmail(password: string, email: string): boolean {
  const cleanEmail = email.trim().toLowerCase();
  if (cleanEmail === '' || password === '') return true;
  return password.toLowerCase() !== cleanEmail;
}

export function validateNewPassword(password: string, email = ''): AuthMessageKey | null {
  if (password === '') return 'errPasswordRequired';
  if (password.length < PASSWORD_MIN_LENGTH) return 'errPasswordTooShort';
  if (password.length > PASSWORD_MAX_LENGTH) return 'errPasswordTooLong';
  if (!isPasswordNotEmail(password, email)) return 'errPasswordMatchesEmail';
  return null;
}

export function validateLoginPassword(password: string): AuthMessageKey | null {
  if (password === '') return 'errPasswordRequired';
  if (password.length > PASSWORD_MAX_LENGTH) return 'errPasswordTooLong';
  return null;
}

export function validateConfirmPassword(password: string, confirm: string): AuthMessageKey | null {
  if (confirm === '') return 'errPasswordRequired';
  if (confirm !== password) return 'errPasswordMismatch';
  return null;
}

export function validateName(raw: string): AuthMessageKey | null {
  const trimmed = raw.trim();
  if (trimmed === '') return 'errNameRequired';
  if (raw.length > NAME_MAX_LENGTH) return 'errNameTooLong';
  return null;
}

export function validateSixDigitCode(code: string): AuthMessageKey | null {
  return /^\d{6}$/.test(code) ? null : 'errCodeIncomplete';
}

export function validateBackupCode(raw: string): AuthMessageKey | null {
  const clean = raw.trim();
  if (clean.length < BACKUP_CODE_MIN_LENGTH || clean.length > BACKUP_CODE_MAX_LENGTH) {
    return 'errBackupCodeInvalid';
  }
  return null;
}

/** 0..4 segments for @dozor/ui PasswordMeter. Passwords shorter than 12 characters never score above 2. */
export function scorePassword(password: string, email = ''): number {
  if (password.length === 0) return 0;
  let score = 1;
  if (password.length >= PASSWORD_MIN_LENGTH) score += 1;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
  if (classes >= 3 || password.length >= 16) score += 1;
  if (password.length >= PASSWORD_MIN_LENGTH && classes >= 3 && isPasswordNotEmail(password, email)) score += 1;
  if (password.length < PASSWORD_MIN_LENGTH) return Math.min(score, 2);
  return Math.min(score, 4);
}

export function strengthLabelKey(score: number): AuthMessageKey {
  switch (score) {
    case 0: return 'strengthEmpty';
    case 1: return 'strengthWeak';
    case 2: return 'strengthFair';
    case 3: return 'strengthGood';
    default: return 'strengthStrong';
  }
}

export type AuthErrorContext = 'login' | 'signup' | 'verify' | 'mfa' | 'forgot' | 'reset' | 'invite' | 'general';

/**
 * Maps API/network failures to non-enumerating user messages.
 * Never reveals whether an email exists on login, signup, or password-reset requests.
 */
export function mapAuthError(error: unknown, context: AuthErrorContext): AuthMessageKey {
  if (error instanceof Error && error.name === 'NetworkError') return 'errNetwork';
  if (error instanceof Error && error.name === 'TimeoutError') return 'errTimeout';
  if (!isApiError(error)) return 'errGeneric';

  switch (error.code) {
    case 'invalid_credentials':
      return 'errInvalidCredentials';
    case 'invalid_code':
      return 'errInvalidCode';
    case 'code_expired':
      return 'errCodeExpired';
    case 'account_locked':
      return 'errAccountLocked';
    case 'rate_limited':
      return 'errRateLimited';
    case 'email_not_verified':
      return 'errEmailNotVerified';
    case 'email_taken':
    case 'conflict':
      return context === 'signup' ? 'errSignupUnavailable' : 'errGeneric';
    case 'password_weak':
      return 'errPasswordWeak';
    case 'password_leaked':
      return 'errPasswordLeaked';
    case 'token_invalid':
    case 'not_found':
      return context === 'forgot' ? 'errGeneric' : 'errTokenInvalid';
    case 'token_expired':
      return 'errTokenExpired';
    case 'unauthenticated':
      return context === 'login' ? 'errInvalidCredentials' : 'errGeneric';
    default:
      return 'errGeneric';
  }
}

export function formatCountdown(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
