import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { CodeInput } from '@dozor/ui/code-input';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { ShieldCheck } from '@phosphor-icons/react/dist/ssr/ShieldCheck';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useRef, useState, type FormEvent } from 'react';
import { isApiError, useActionKey } from '../../app/public';
import { messages } from './messages';
import type { AuthSource, AuthUser } from './source';
import { CODE_LENGTH, mapAuthError, validateBackupCode, validateSixDigitCode } from './validation';

export interface MfaChallengeCardProps {
  readonly ticket: string;
  readonly source: AuthSource;
  readonly onAuthenticated: (user: AuthUser) => Promise<void> | void;
  readonly onCancel: () => void;
}

const ATTEMPTS_MATCH = /(\d+)\s+attempts?\s+left/i;

function extractAttemptsLeft(error: unknown): number | null {
  if (!isApiError(error)) return null;
  const hit = ATTEMPTS_MATCH.exec(error.message);
  if (hit?.[1] === undefined) return null;
  const n = Number(hit[1]);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function MfaChallengeCard({ ticket, source, onAuthenticated, onCancel }: MfaChallengeCardProps) {
  const t = messages.useT();
  const actionKey = useActionKey();
  const [mode, setMode] = useState<'totp' | 'backup'>('totp');
  const [code, setCode] = useState('');
  const [backupCode, setBackupCode] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const codeFieldIdRef = useRef<string>('');
  const backupInputRef = useRef<HTMLInputElement>(null);

  const focusControl = (): void => {
    if (mode === 'totp') {
      if (codeFieldIdRef.current !== '') document.getElementById(codeFieldIdRef.current)?.focus();
    } else {
      backupInputRef.current?.focus();
    }
  };

  const submitTotp = async (digits: string): Promise<void> => {
    if (submitting) return;
    const errKey = validateSixDigitCode(digits);
    if (errKey !== null) {
      setFieldError(t(errKey));
      setFormError(null);
      focusControl();
      return;
    }
    setSubmitting(true);
    setFieldError(null);
    setFormError(null);
    try {
      const user = await source.submitMfa({ ticket, code: digits }, actionKey.key());
      actionKey.settle();
      setCode('');
      await onAuthenticated(user);
    } catch (error) {
      actionKey.settle(error);
      setCode('');
      const left = extractAttemptsLeft(error);
      if (isApiError(error, 'invalid_code') && left !== null) {
        setFieldError(`${t('errInvalidCode')} ${t('attemptsLeft', { count: left })}`);
      } else {
        const msgKey = mapAuthError(error, 'mfa');
        if (isApiError(error, 'invalid_code') || isApiError(error, 'code_expired')) {
          setFieldError(t(msgKey));
        } else {
          setFormError(t(msgKey));
        }
      }
      focusControl();
    } finally {
      setSubmitting(false);
    }
  };

  const onSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (mode === 'totp') {
      await submitTotp(code);
      return;
    }
    if (submitting) return;
    const errKey = validateBackupCode(backupCode);
    if (errKey !== null) {
      setFieldError(t(errKey));
      setFormError(null);
      backupInputRef.current?.focus();
      return;
    }
    const clean = backupCode.trim();
    setSubmitting(true);
    setFieldError(null);
    setFormError(null);
    try {
      const user = await source.submitMfa({ ticket, backup_code: clean }, actionKey.key());
      actionKey.settle();
      setBackupCode('');
      await onAuthenticated(user);
    } catch (error) {
      actionKey.settle(error);
      setBackupCode('');
      const msgKey = mapAuthError(error, 'mfa');
      if (isApiError(error, 'invalid_code')) setFieldError(t(msgKey));
      else setFormError(t(msgKey));
      backupInputRef.current?.focus();
    } finally {
      setSubmitting(false);
    }
  };

  const switchMode = (): void => {
    setMode((m) => (m === 'totp' ? 'backup' : 'totp'));
    setCode('');
    setBackupCode('');
    setFieldError(null);
    setFormError(null);
  };

  return (
    <div className="auth-bare-wrap">
      <section className="auth-card-shell" aria-labelledby="mfa-heading">
        <ShieldCheck size={32} className="auth-icon-accent" aria-hidden="true" />
        <div className="auth-header">
          <h1 id="mfa-heading" className="auth-title">{t('mfaChallengeHeading')}</h1>
          <p className="auth-subtitle">{mode === 'totp' ? t('mfaChallengeSubtitle') : t('mfaBackupSubtitle')}</p>
        </div>

        {formError !== null && (
          <Banner tone="problem" announce="assertive" icon={<Warning size={18} />} title={formError} />
        )}

        <form className="auth-form" onSubmit={(e) => { void onSubmit(e); }} noValidate>
          {mode === 'totp' ? (
            <Field label={t('codeLabel')} error={fieldError} required>
              {(control) => {
                codeFieldIdRef.current = control.id;
                return (
                  <CodeInput
                    {...control}
                    size="md"
                    length={CODE_LENGTH}
                    value={code}
                    disabled={submitting}
                    getDigitLabel={(index, total) => t('codeDigitLabel', { index: index + 1, total })}
                    getValueLabel={(val, total) => t('codeValueLabel', { length: val.length, total })}
                    onChange={(next) => {
                      setCode(next);
                      if (fieldError !== null) setFieldError(null);
                    }}
                    onComplete={(full) => { void submitTotp(full); }}
                  />
                );
              }}
            </Field>
          ) : (
            <Field label={t('backupCodeLabel')} error={fieldError} required>
              {(control) => (
                <Input
                  {...control}
                  ref={backupInputRef}
                  type="text"
                  autoComplete="off"
                  placeholder={t('backupCodePlaceholder')}
                  value={backupCode}
                  disabled={submitting}
                  onChange={(e) => {
                    setBackupCode(e.target.value);
                    if (fieldError !== null) setFieldError(null);
                  }}
                />
              )}
            </Field>
          )}

          <div className="auth-actions">
            <Button type="submit" variant="primary" loading={submitting}>
              {t('signInBtn')}
            </Button>
            <Button type="button" variant="ghost" onClick={onCancel} disabled={submitting}>
              {t('cancelMfaBtn')}
            </Button>
          </div>
        </form>

        <p className="auth-footer-meta">
          <button type="button" className="auth-link-button" onClick={switchMode}>
            {mode === 'totp' ? t('useBackupCodeLink') : t('useTotpLink')}
          </button>
        </p>
      </section>
    </div>
  );
}
