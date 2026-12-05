import { isAbort, isApiError, keyIsSettled, type ApiError } from '../../app/public';
import { ATTEMPTS_LEFT_HEADER } from './contract';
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

export type AuthErrorContext = 'enable' | 'oauth' | 'login' | 'signup' | 'verify' | 'mfa' | 'forgot' | 'reset' | 'invite' | 'general';

/**
 * Maps API/network failures to user messages.
 * An UNKNOWN outcome (the request may have been applied) is checked first, before any other branch.
 * Sign-in, password reset and "forgot" never say whether an address has an account. Sign-up DOES: the server answers `email_taken`
 * (409) for an existing address and the screen shows its own text (errSignupUnavailable), which discloses the account. That is
 * an open owner question (enumeration on sign-up), not a decision made here.
 */
/**
 * The outcome of the request is unknown: the Idempotency-Key was NOT settled (the app's `keyIsSettled`), so the action may have been
 * applied although the answer is an error: a 5xx, a 408, `idempotency_in_progress`, `mayHaveBeenApplied` (a 2xx that did not parse, a
 * lost connection on a POST), or an error that is not an ApiError at all. A 4xx that is not an API answer (a proxy page) is settled.
 * The key is kept for these, so a retry with the same body is safe; the user must be told, and the state read again.
 */
export function isUnknownOutcome(error: unknown): boolean {
  return error !== undefined && !isAbort(error) && !keyIsSettled(error);
}

export function mapAuthError(error: unknown, context: AuthErrorContext): AuthMessageKey {
  if (isUnknownOutcome(error)) {
    if (context === 'reset') return 'errResetUnknown';
    if (context === 'enable') return 'errEnableUnknown';
    return 'errUnknownOutcome';
  }
  // A lost connection and a timeout are never settled, so they were mapped above: here only an abort or a settled ApiError is left.
  if (!isApiError(error)) return context === 'oauth' ? 'errOAuthFailed' : 'errGeneric';
  return mapApiCode(error, context);
}

/**
 * A failed READ (a GET: the invite preview). Nothing was written, so "the action may already have been applied" would be wrong: a lost
 * connection, a timeout and a server failure each get their own text, and a refusal (4xx) is read by its code as for a write.
 */
export function mapReadError(error: unknown, context: AuthErrorContext): AuthMessageKey {
  if (error instanceof Error && error.name === 'NetworkError') return 'errNetwork';
  if (error instanceof Error && error.name === 'TimeoutError') return 'errTimeout';
  if (!isApiError(error)) return 'errGeneric';
  if (error.status >= 500 || error.status === 408 || error.code === 'invalid_response') return 'errServer';
  return mapApiCode(error, context);
}

/** The refusals the server names by code (a settled 4xx). */
function mapApiCode(error: ApiError, context: AuthErrorContext): AuthMessageKey {
  if (context === 'oauth') {
    // a provider sign-in has no password: "wrong email or password" would be a lie here
    switch (error.code) {
      case 'token_invalid':
      case 'token_expired':
      case 'invalid_code':
        return 'errOAuthState';
      case 'account_locked':
        return 'errAccountLocked';
      case 'rate_limited':
        return 'errRateLimited';
      default:
        return 'errOAuthFailed';
    }
  }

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

export type ValidationField = 'email' | 'password' | 'name' | 'code';

/** A `validation_failed` answer that names the request field: which form field it belongs to and what to say there; null for any other error. */
export function fieldErrorFrom(error: unknown): { readonly field: ValidationField; readonly key: AuthMessageKey } | null {
  if (!isApiError(error, 'validation_failed') || error.field === undefined) return null;
  const name = error.field.toLowerCase();
  if (name.includes('email')) return { field: 'email', key: 'errEmailInvalid' };
  if (name.includes('password')) return { field: 'password', key: 'errPasswordWeak' };
  if (name.includes('name')) return { field: 'name', key: 'errNameRequired' };
  if (name.includes('code')) return { field: 'code', key: 'errInvalidCode' };
  return null;
}

/** Only a lost connection is worth repeating as it is: any other failure of an exchange (a used code, a bad state) needs a fresh start. */
export function isTransientFailure(error: unknown): boolean {
  return error instanceof Error && (error.name === 'NetworkError' || error.name === 'TimeoutError');
}

// The pending-sign-in marker and the address handed from sign-up to the code screen live in sessionStorage (tab-bound, not in the URL).
export const OAUTH_PENDING_PREFIX = 'oauth_pending:';
export const PENDING_EMAIL_KEY = 'dozor.auth.pendingEmail';

/** How long a sign-in started on this tab may take before its marker is stale. */
export const OAUTH_PENDING_TTL_MS = 10 * 60 * 1000;

export function markOAuthPending(provider: string, now: number = Date.now()): void {
  try {
    const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-');
    sessionStorage.setItem(`${OAUTH_PENDING_PREFIX}${provider}`, `${nonce}.${String(now)}`);
  } catch {
    // storage blocked: the callback then asks the user to confirm, which is the safe direction
  }
}

/** True for a marker of this provider that is at most 10 minutes old (a stale or malformed one does not count). */
export function hasOAuthPending(provider: string, now: number = Date.now()): boolean {
  try {
    const raw = sessionStorage.getItem(`${OAUTH_PENDING_PREFIX}${provider}`);
    if (raw === null) return false;
    const at = Number(raw.slice(raw.lastIndexOf('.') + 1));
    return Number.isFinite(at) && now - at >= 0 && now - at <= OAUTH_PENDING_TTL_MS;
  } catch {
    return false;
  }
}

export function clearOAuthPending(provider: string): void {
  try { sessionStorage.removeItem(`${OAUTH_PENDING_PREFIX}${provider}`); } catch { /* nothing to clear */ }
}

export function rememberPendingEmail(email: string): void {
  try { sessionStorage.setItem(PENDING_EMAIL_KEY, email); } catch { /* the code screen then asks for the address */ }
}

export function clearPendingEmail(): void {
  try { sessionStorage.removeItem(PENDING_EMAIL_KEY); } catch { /* nothing to clear */ }
}

export function readPendingEmail(): string {
  try { return sessionStorage.getItem(PENDING_EMAIL_KEY) ?? ''; } catch { return ''; }
}

const FRAGMENT_TOKEN_MAX = 512;

/** The `token` of the address fragment (`#token=...`, the reset link), trimmed; null when there is none or it is over the contract bound. */
export function readFragmentToken(hash: string): string | null {
  const raw = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash).get('token');
  const token = raw?.trim() ?? '';
  return token !== '' && token.length <= FRAGMENT_TOKEN_MAX ? token : null;
}

// Module level, so a second invocation of the initializer of the same mount (StrictMode) still sees a token that was already stripped.
// It is bound to the history entry it came from: a render that never committed cannot hand the token to a later visit.
let captured: { readonly token: string; readonly entry: string } | null = null;

export function captureResetToken(routerHash: string, entry: string | undefined): string | null {
  const fromAddress = readFragmentToken(window.location.hash) ?? readFragmentToken(routerHash);
  if (fromAddress !== null) {
    captured = entry === undefined ? null : { token: fromAddress, entry };
    // before any request or render: the fragment leaves the history entry (the router state is cleaned by the effect)
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
    return fromAddress;
  }
  return captured !== null && captured.entry === entry ? captured.token : null;
}

export function dropResetToken(): void {
  captured = null;
}

// The password typed at sign-up lives in this variable only (never in storage or the URL): from the sign-up form to the code screen,
// then it is dropped. A reload loses it: the server then confirms the address and asks for a new password.
let pendingSignup: { readonly email: string; readonly password: string } | null = null;

export function rememberPendingSignupPassword(email: string, password: string): void {
  pendingSignup = { email: email.trim().toLowerCase(), password };
}

/** The signup password, only for the same address it was typed with. */
export function readPendingSignupPassword(email: string): string | null {
  return pendingSignup !== null && pendingSignup.email === email.trim().toLowerCase() ? pendingSignup.password : null;
}

export function clearPendingSignupPassword(): void {
  pendingSignup = null;
}

/** The `token` of the address (invitation), trimmed; null when there is none. */
export function readTokenOnce(searchStr: string): string | null {
  const raw = new URLSearchParams(searchStr).get('token');
  return raw !== null && raw.trim() !== '' ? raw.trim() : null;
}

/** The most tries a person can be told about; anything larger is not a counter of this server. */
const ATTEMPTS_LEFT_MAX = 20;

/**
 * The tries left after a wrong second factor: the `x-dozor-attempts-left` header of the 400 `invalid_code` answer, read from the
 * `headers` the API client keeps on the error. Only a plain small integer counts; a missing, malformed or absurd value gives null
 * (nothing is shown), never a guess.
 */
export function attemptsLeftOf(error: unknown): number | null {
  if (!isApiError(error, 'invalid_code') || !('headers' in error) || !(error.headers instanceof Headers)) return null;
  const raw = error.headers.get(ATTEMPTS_LEFT_HEADER);
  if (raw === null || !/^\d{1,2}$/.test(raw)) return null;
  const left = Number(raw);
  return left <= ATTEMPTS_LEFT_MAX ? left : null;
}
