import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { Link } from '@tanstack/react-router';
import { useRef, useState, type FormEvent } from 'react';
import { isApiError, useActionKey } from '../../app/public';
import { messages } from './messages';
import type { AuthSource } from './source';
import { useAuthSource } from './useAuthSource';
import { fieldErrorFrom, mapAuthError, validateEmail } from './validation';
import './auth.css';

export function ForgotPasswordView({ source }: { readonly source: AuthSource }) {
  const t = messages.useT();
  const actionKey = useActionKey();
  const [email, setEmail] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);

  const onSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (submitting) return;
    const eErr = validateEmail(email);
    setEmailError(eErr === null ? null : t(eErr));
    setFormError(null);
    if (eErr !== null) {
      emailRef.current?.focus();
      return;
    }
    setSubmitting(true);
    try {
      await source.forgotPassword(email.trim(), actionKey.key());
      actionKey.settle();
      setSent(true);
    } catch (error) {
      actionKey.settle(error);
      // Never reveal whether an email exists: 404/not_found is treated identically to 202 Accepted.
      if (isApiError(error, 'not_found')) {
        setSent(true);
      } else if (fieldErrorFrom(error)?.field === 'email') {
        setEmailError(t('errEmailInvalid'));
        emailRef.current?.focus();
      } else {
        setFormError(t(mapAuthError(error, 'forgot')));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-bare-wrap">
      <section className="auth-card-shell" aria-labelledby="forgot-heading">
        <Link to="/login" className="auth-back-link">
          <ArrowLeft size={15} aria-hidden="true" />
          {t('backToLogin')}
        </Link>

        {sent ? (
          <>
            <div className="auth-header">
              <h1 id="forgot-heading" className="auth-title">{t('forgotSentTitle')}</h1>
              <p className="auth-subtitle">{t('forgotSentText')}</p>
            </div>
            <div className="auth-actions">
              <Link to="/login" className="auth-link">{t('backToLogin')}</Link>
            </div>
          </>
        ) : (
          <>
            <div className="auth-header">
              <h1 id="forgot-heading" className="auth-title">{t('forgotHeading')}</h1>
              <p className="auth-subtitle">{t('forgotSubtitle')}</p>
            </div>

            {formError !== null && (
              <Banner tone="problem" announce="assertive" icon={<Warning size={18} />} title={formError} />
            )}

            <form className="auth-form" onSubmit={(e) => { void onSubmit(e); }} noValidate>
              <Field label={t('workEmail')} error={emailError} required>
                {(control) => (
                  <Input
                    {...control}
                    ref={emailRef}
                    type="email"
                    autoComplete="email"
                    autoFocus
                    placeholder={t('emailPlaceholder')}
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      if (emailError !== null) setEmailError(null);
                    }}
                  />
                )}
              </Field>

              <Button type="submit" variant="primary" loading={submitting}>
                {t('sendResetBtn')}
              </Button>
            </form>
          </>
        )}
      </section>
    </div>
  );
}

export default function ForgotPasswordPage() {
  const source = useAuthSource();
  return source === null ? null : <ForgotPasswordView source={source} />;
}
