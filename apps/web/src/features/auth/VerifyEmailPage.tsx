import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { CodeInput } from '@dozor/ui/code-input';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { EnvelopeOpen } from '@phosphor-icons/react/dist/ssr/EnvelopeOpen';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { isApiError, safeNextPath, useActionKey, useSessionActions, useSessionState } from '../../app/public';
import { landingPath, useLanding } from './landing';
import { messages } from './messages';
import type { AuthSource } from './source';
import { useAuthSource } from './useAuthSource';
import {
  CODE_LENGTH,
  RESEND_COOLDOWN_SECONDS,
  formatCountdown,
  clearPendingEmail,
  clearPendingSignupPassword,
  readPendingSignupPassword,
  fieldErrorFrom,
  isUnknownOutcome,
  readPendingEmail,
  mapAuthError,
  validateEmail,
  validateSixDigitCode,
} from './validation';
import './auth.css';

/**
 * What the person is told after the address is confirmed, when the password typed at sign-up does not (certainly) sign in (T-205):
 * - `cleared`: none was sent (a reload drops it), so the server cleared the stored one and mailed a link to choose a new one;
 * - `mismatch`: one was sent but it was not the stored one (someone else signed up with the address first): cleared the same way;
 * - `unknown`: one was sent but the answer was lost (or did not say), so the page cannot tell whether it was kept.
 */
type PasswordNotice = 'cleared' | 'mismatch' | 'unknown';

const NOTICE_TEXT = {
  cleared: 'verifyPasswordResetText',
  mismatch: 'verifyPasswordMismatchText',
  unknown: 'verifyPasswordUnknownText',
} as const satisfies Record<PasswordNotice, string>;

/**
 * From the answer of the server (`passwordKept`, null when there is none to read); null = the password still signs in, the person
 * goes on. Without a password sent the server always clears it, so that case needs no answer.
 */
function noticeOf(sentPassword: boolean, passwordKept: boolean | null): PasswordNotice | null {
  if (passwordKept === true) return null;
  if (!sentPassword) return 'cleared';
  return passwordKept === false ? 'mismatch' : 'unknown';
}

export function VerifyEmailView({ source, resendCooldownSeconds = RESEND_COOLDOWN_SECONDS }: { readonly source: AuthSource; readonly resendCooldownSeconds?: number }) {
  const t = messages.useT();
  const navigate = useNavigate();
  const sessionActions = useSessionActions();
  const sessionState = useSessionState();
  const land = useLanding();
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });

  const params = useMemo(() => new URLSearchParams(searchStr), [searchStr]);
  // the address comes from the sign-up/sign-in screen by sessionStorage, never from the URL; read once
  const [initialEmail] = useState(() => {
    const stored = readPendingEmail();
    return validateEmail(stored) === null ? stored.trim() : '';
  });
  // The password typed at sign-up: in memory only (never storage or URL), dropped after the confirmation or when the page is left.
  // After a reload it is gone: the server then confirms the address and asks for a new password (shown below).
  const [signupPassword] = useState(() => (initialEmail === '' ? null : readPendingSignupPassword(initialEmail)));
  useEffect(() => clearPendingSignupPassword, []);
  const safeNext = useMemo(() => safeNextPath(params.get('next')), [params]);

  const verifyKey = useActionKey();
  const resendKey = useActionKey();

  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [resendNotice, setResendNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  // After an unknown outcome the session is read again: if the server did confirm the address, the user is signed in and told about
  // the password (the notice below), since the answer that would say whether it was kept is lost.
  const [recheck, setRecheck] = useState(false);
  // The address is confirmed but the password of the sign-up does not (certainly) sign in: the person is told to set a new one.
  const [passwordNotice, setPasswordNotice] = useState<PasswordNotice | null>(null);
  const sentPassword = useRef(false);
  const [cooldown, setCooldown] = useState(resendCooldownSeconds);

  const emailRef = useRef<HTMLInputElement>(null);
  const codeFieldIdRef = useRef<string>('');

  useEffect(() => {
    if (recheck && sessionState.status === 'authenticated') {
      clearPendingEmail();
      clearPendingSignupPassword();
      // The answer was lost: whether a password that was sent is kept is not known (T-205), so it is not passed over in silence.
      setPasswordNotice(noticeOf(sentPassword.current, null));
    }
  }, [recheck, sessionState.status]);

  useEffect(() => {
    if (cooldown <= 0) return undefined;
    const timer = window.setInterval(() => {
      setCooldown((s) => (s > 0 ? s - 1 : 0));
    }, 1000);
    return () => { window.clearInterval(timer); };
  }, [cooldown]);

  const focusCode = (): void => {
    if (codeFieldIdRef.current !== '') document.getElementById(codeFieldIdRef.current)?.focus();
  };

  const submitDigits = async (digits: string): Promise<void> => {
    if (submitting) return;
    const eErr = validateEmail(email);
    const cErr = validateSixDigitCode(digits);
    setEmailError(eErr === null ? null : t(eErr));
    setCodeError(cErr === null ? null : t(cErr));
    setFormError(null);
    if (eErr !== null) {
      // the code field moves the focus to its last cell right after onComplete returns: ours must come after that
      queueMicrotask(() => { emailRef.current?.focus(); });
      return;
    }
    if (cErr !== null) {
      focusCode();
      return;
    }
    const cleanEmail = email.trim();
    // A recheck left by an earlier lost answer must not outlive this attempt: its 'unknown' would overwrite the real answer below.
    setRecheck(false);
    setSubmitting(true);
    try {
      // only with the address it was typed for
      const password = signupPassword !== null && cleanEmail.toLowerCase() === initialEmail.toLowerCase() ? signupPassword : null;
      sentPassword.current = password !== null;
      const outcome = await source.verifyEmail(password === null ? { email: cleanEmail, code: digits } : { email: cleanEmail, code: digits, password }, verifyKey.key());
      verifyKey.settle();
      setCode('');
      clearPendingEmail();
      clearPendingSignupPassword();
      // The server says whether the password was kept (T-205); the page no longer infers it from what it sent.
      const notice = noticeOf(password !== null, outcome.passwordKept);
      if (notice !== null) setPasswordNotice(notice);
      await sessionActions.signedIn();
      // the first sign-in of an account without a company goes to the wizard, not through the refusal of `/` (T-375 D4)
      if (notice === null) land(safeNext);
    } catch (error) {
      verifyKey.settle(error);
      if (isUnknownOutcome(error)) {
        // the code is kept: a retry replays the same body under the same Idempotency-Key
        setFormError(t(mapAuthError(error, 'verify')));
        if (sessionState.status !== 'authenticated') {
          setRecheck(true);
          try { await sessionActions.signedIn(); } catch { /* still signed out: the message above stands */ }
        }
        return;
      }
      setCode('');
      const msgKey = mapAuthError(error, 'verify');
      if (isApiError(error, 'invalid_code') || isApiError(error, 'code_expired')) {
        setCodeError(t(msgKey));
      } else if (fieldErrorFrom(error)?.field === 'email') {
        setEmailError(t('errEmailInvalid'));
        emailRef.current?.focus();
        return;
      } else {
        setFormError(t(msgKey));
      }
      focusCode();
    } finally {
      setSubmitting(false);
    }
  };

  const onSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    await submitDigits(code);
  };

  const onResend = async (): Promise<void> => {
    if (resending || cooldown > 0) return;
    const eErr = validateEmail(email);
    if (eErr !== null) {
      setEmailError(t(eErr));
      emailRef.current?.focus();
      return;
    }
    setResending(true);
    setFormError(null);
    setResendNotice(null);
    try {
      await source.resendVerification(email.trim(), resendKey.key());
      resendKey.settle();
      setCooldown(RESEND_COOLDOWN_SECONDS);
      setResendNotice(t('resendSent'));
    } catch (error) {
      resendKey.settle(error);
      if (isApiError(error, 'not_found')) {
        // answered like forgot-password: whether the address exists is not revealed
        setCooldown(RESEND_COOLDOWN_SECONDS);
        setResendNotice(t('resendSent'));
      } else {
        setFormError(t(mapAuthError(error, 'verify')));
      }
    } finally {
      setResending(false);
    }
  };

  if (passwordNotice !== null) {
    return (
      <div className="auth-bare-wrap">
        <section className="auth-card-shell" aria-labelledby="verify-heading">
          <EnvelopeOpen size={36} className="auth-icon-accent" aria-hidden="true" />
          <div className="auth-header">
            <h1 id="verify-heading" className="auth-title">{t('verifyPasswordResetTitle')}</h1>
            <p className="auth-subtitle">{t(NOTICE_TEXT[passwordNotice])}</p>
          </div>
          <div className="auth-actions">
            <Button variant="primary" onClick={() => { void navigate({ href: landingPath(sessionState, safeNext) }); }}>
              {t('verifyContinueBtn')}
            </Button>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="auth-bare-wrap">
      <section className="auth-card-shell" aria-labelledby="verify-heading">
        <EnvelopeOpen size={36} className="auth-icon-accent" aria-hidden="true" />
        <div className="auth-header">
          <h1 id="verify-heading" className="auth-title">{t('verifyHeading')}</h1>
          <p className="auth-subtitle">
            {initialEmail !== '' ? (
              <>
                {t('verifyLeadPrefix')}
                <strong>{initialEmail}</strong>
                {t('verifyLeadSuffix')}
              </>
            ) : (
              t('verifyLeadNoEmail')
            )}
          </p>
        </div>

        {formError !== null && (
          <Banner tone="problem" announce="assertive" icon={<Warning size={18} />} title={formError} />
        )}
        {resendNotice !== null && (
          <Banner tone="notice" announce="polite" title={resendNotice} />
        )}

        <form className="auth-form" onSubmit={(e) => { void onSubmit(e); }} noValidate>
          {(initialEmail === '' || emailError !== null) && (
            <Field label={t('emailLabel')} error={emailError} required>
              {(control) => (
                <Input
                  {...control}
                  ref={emailRef}
                  type="email"
                  autoComplete="email"
                  placeholder={t('emailPlaceholder')}
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (emailError !== null) setEmailError(null);
                  }}
                />
              )}
            </Field>
          )}

          <Field label={t('codeLabel')} error={codeError} required>
            {(control) => {
              codeFieldIdRef.current = control.id;
              return (
                <CodeInput
                  {...control}
                  size="lg"
                  length={CODE_LENGTH}
                  value={code}
                  getDigitLabel={(index, total) => t('codeDigitLabel', { index: index + 1, total })}
                  getValueLabel={(val, total) => t('codeValueLabel', { length: val.length, total })}
                  onChange={(next) => {
                    setCode(next);
                    if (codeError !== null) setCodeError(null);
                  }}
                  onComplete={(full) => { void submitDigits(full); }}
                />
              );
            }}
          </Field>

          <div className="auth-actions">
            <Button type="submit" variant="primary" loading={submitting}>
              {t('verifyBtn')}
            </Button>
          </div>
        </form>

        <p className="auth-footer-meta">
          {t('didNotReceive')}{' '}
          {cooldown > 0 ? (
            <span>{t('resendIn', { time: formatCountdown(cooldown) })}</span>
          ) : (
            <button type="button" className="auth-link-button" disabled={resending} onClick={() => { void onResend(); }}>
              {t('resendBtn')}
            </button>
          )}
          {' · '}
          <Link to="/signup" className="auth-link">
            {t('changeEmail')}
          </Link>
        </p>
      </section>
    </div>
  );
}

export default function VerifyEmailPage() {
  const source = useAuthSource();
  return source === null ? null : <VerifyEmailView source={source} />;
}
