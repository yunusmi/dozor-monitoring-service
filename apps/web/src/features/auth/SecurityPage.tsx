import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Card, CardText } from '@dozor/ui/card';
import { CodeInput } from '@dozor/ui/code-input';
import { Field } from '@dozor/ui/field';
import { QrCode } from '@dozor/ui/qr-code';
import { Tag } from '@dozor/ui/tag';
import { Check } from '@phosphor-icons/react/dist/ssr/Check';
import { CircleNotch } from '@phosphor-icons/react/dist/ssr/CircleNotch';
import { Copy } from '@phosphor-icons/react/dist/ssr/Copy';
import { DownloadSimple } from '@phosphor-icons/react/dist/ssr/DownloadSimple';
import { Key } from '@phosphor-icons/react/dist/ssr/Key';
import { ShieldCheck } from '@phosphor-icons/react/dist/ssr/ShieldCheck';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { create } from 'qrcode';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ErrorScreen, isApiError, queryKey, useActionKey, useLeaveGuard, useSessionState, type QueryScope } from '../../app/public';
import { messages } from './messages';
import type { AuthSource, MfaSetupData } from './source';
import { useAuthSource } from './useAuthSource';
import { CODE_LENGTH, isUnknownOutcome, mapAuthError, validateSixDigitCode } from './validation';
import './auth.css';

function formatSecretGroups(secret: string): string {
  return secret.replace(/(.{4})/g, '$1 ').trim();
}

export function SecurityView({ source }: { readonly source: AuthSource }) {
  const t = messages.useT();
  // not useSession(): after a sign-out the state turns signed-out for one render before the route changes, and useSession throws then
  const sessionState = useSessionState();
  const company = sessionState.status === 'authenticated' ? sessionState.company : null;
  const queryClient = useQueryClient();
  const setupKey = useActionKey();
  const enableKey = useActionKey();

  const scope: QueryScope = { orgId: company?.id ?? 'user', envId: null };
  const meKey = queryKey(scope, 'auth', 'me');

  const meQuery = useQuery({
    queryKey: meKey,
    queryFn: ({ signal }) => source.getMe(signal),
  });

  const [setupData, setSetupData] = useState<MfaSetupData | null>(null);
  // Encoded here, drawn by the kit (one QR renderer for the app). A URL the encoder refuses shows no code: the key below is the fallback.
  const qrModules = useMemo(() => {
    if (setupData === null) return null;
    try {
      return create(setupData.otpauth_url, { errorCorrectionLevel: 'M' }).modules;
    } catch {
      return null;
    }
  }, [setupData]);
  const [setupLoading, setSetupLoading] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);

  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string | null>(null);
  const [enableError, setEnableError] = useState<string | null>(null);
  const [enabling, setEnabling] = useState(false);

  const [backupCodes, setBackupCodes] = useState<readonly string[] | null>(null);
  const [codesLost, setCodesLost] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [copiedBackup, setCopiedBackup] = useState(false);

  const codeFieldIdRef = useRef<string>('');

  // The backup codes are shown once: leaving (a link, back, closing the tab) asks first.
  const showingCodes = backupCodes !== null;
  // The shared guard blocks and holds the navigation; the question stays the browser's own confirm (no dialog here, by design).
  const leave = useLeaveGuard(showingCodes);
  const leaveStatus = leave.status;
  useEffect(() => {
    if (leaveStatus !== 'blocked') return;
    if (window.confirm(t('backupLeaveConfirm'))) leave.proceed();
    else leave.reset();
    // leave.proceed/reset are bound to this blocked navigation; the status change is the trigger
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaveStatus]);

  const focusCode = (): void => {
    if (codeFieldIdRef.current !== '') document.getElementById(codeFieldIdRef.current)?.focus();
  };

  const startSetup = async (): Promise<void> => {
    if (setupLoading) return;
    setSetupLoading(true);
    setSetupError(null);
    setCode('');
    setCodeError(null);
    setEnableError(null);
    try {
      const data = await source.setupMfa(setupKey.key());
      setupKey.settle();
      setSetupData(data);
    } catch (error) {
      setupKey.settle(error);
      setSetupError(t(mapAuthError(error, 'general')));
    } finally {
      setSetupLoading(false);
    }
  };

  const submitCode = async (digits: string): Promise<void> => {
    if (enabling || setupData === null) return;
    const errKey = validateSixDigitCode(digits);
    if (errKey !== null) {
      setCodeError(t(errKey));
      setEnableError(null);
      focusCode();
      return;
    }
    setEnabling(true);
    setCodeError(null);
    setEnableError(null);
    try {
      const result = await source.enableMfa(digits, enableKey.key());
      enableKey.settle();
      setCode('');
      setSetupData(null);
      setBackupCodes(result.backup_codes);
      await queryClient.invalidateQueries({ queryKey: meKey });
    } catch (error) {
      enableKey.settle(error);
      if (isUnknownOutcome(error)) {
        // The server may have turned 2FA on although the answer was lost (and then the backup codes were never shown). Keep the code,
        // so a retry replays the same body under the same key, and read the profile again: if 2FA is on, say so.
        setEnableError(t(mapAuthError(error, 'enable')));
        try {
          await queryClient.refetchQueries({ queryKey: meKey });
          const fresh = queryClient.getQueryData<{ readonly mfa_enabled: boolean }>(meKey);
          if (fresh?.mfa_enabled === true) {
            setCodesLost(true);
            setEnableError(null);
            setSetupData(null);
            setCode('');
          }
        } catch {
          // the profile could not be read either: the message above stands, the code stays for a retry
        }
        return;
      }
      setCode('');
      const msgKey = mapAuthError(error, 'mfa');
      if (isApiError(error, 'invalid_code') || isApiError(error, 'code_expired')) {
        setCodeError(t(msgKey));
      } else {
        setEnableError(t(msgKey));
      }
      focusCode();
    } finally {
      setEnabling(false);
    }
  };

  const onSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    await submitCode(code);
  };

  const copyText = async (value: string, kind: 'secret' | 'backup'): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      return; // no clipboard permission: the text stays on screen to be copied by hand, no "copied" mark
    }
    if (kind === 'secret') {
      setCopiedSecret(true);
    } else {
      setCopiedBackup(true);
    }
  };

  const downloadBackupCodes = (): void => {
    if (backupCodes === null) return;
    const blob = new Blob([backupCodes.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'dozor-backup-codes.txt';
    link.click();
    // not in the same tick: some browsers start the download after the click handler returns
    window.setTimeout(() => { URL.revokeObjectURL(url); }, 0);
  };

  if (meQuery.isPending) {
    return (
      <div className="auth-page">
        <h1 className="auth-page-title">{t('securityTitle')}</h1>
        <div className="auth-actions" role="status">
          <CircleNotch size={18} className="auth-icon-accent" aria-hidden="true" />
          <span>{t('sessionsLoading')}</span>
        </div>
      </div>
    );
  }

  if (meQuery.isError) {
    const kind = meQuery.error instanceof Error && meQuery.error.name === 'NetworkError' ? 'offline' : 'server';
    return <ErrorScreen kind={kind} onRetry={() => { void meQuery.refetch(); }} />;
  }

  return (
    <div className="auth-page">
      <div className="auth-page-header">
        <h1 className="auth-page-title">{t('securityTitle')}</h1>
        <Link to="/settings/sessions" className="auth-link">{t('sessionsTitle')}</Link>
      </div>

      {backupCodes !== null ? (
        <section className="auth-card-shell" aria-labelledby="backup-heading">
          <Key size={28} className="auth-icon-accent" aria-hidden="true" />
          <div className="auth-header">
            <h2 id="backup-heading" className="auth-title">{t('backupTitle')}</h2>
            <p className="auth-subtitle">{t('backupSubtitle')}</p>
          </div>
          <div className="auth-backup-grid">
            {backupCodes.map((b) => (
              <span key={b}>{b}</span>
            ))}
          </div>
          <div className="auth-actions">
            <Button
              type="button"
              variant="ghost"
              icon={copiedBackup ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
              onClick={() => { void copyText(backupCodes.join('\n'), 'backup'); }}
            >
              {copiedBackup ? t('copiedBtn') : t('copyBtn')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              icon={<DownloadSimple size={15} aria-hidden="true" />}
              onClick={downloadBackupCodes}
            >
              {t('downloadBtn')}
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                setBackupCodes(null);
                setCopiedBackup(false);
              }}
            >
              {t('backupDoneBtn')}
            </Button>
          </div>
        </section>
      ) : meQuery.data.mfa_enabled ? (
        <Card title={t('securityEnabledTitle')} titleLevel={2}>
          <div className="auth-actions">
            <Tag variant="accent">{t('twoFaTag')}</Tag>
            <ShieldCheck size={18} className="auth-icon-accent" aria-hidden="true" />
          </div>
          <CardText>{t('securityEnabledText')}</CardText>
          {codesLost && <Banner tone="notice" announce="polite" title={t('securityCodesLost')} />}
        </Card>
      ) : setupData !== null ? (
        <section className="auth-card-shell auth-card-shell-wide" aria-labelledby="setup-heading">
          <div className="auth-mfa-setup">
            <div className="auth-qr-col">
              {qrModules !== null && (
                <div className="auth-qr-box">
                  <QrCode modules={qrModules} label={t('mfaQrAlt')} className="auth-qr-svg" />
                </div>
              )}
              <span className="dz-sr-only">{t('mfaSecretLabel')}</span>
              <code className="auth-mono">{formatSecretGroups(setupData.secret)}</code>
              <Button
                type="button"
                variant="ghost"
                icon={copiedSecret ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                onClick={() => { void copyText(setupData.secret, 'secret'); }}
              >
                {copiedSecret ? t('copiedBtn') : t('copyBtn')}
              </Button>
            </div>

            <div className="auth-form">
              <h2 id="setup-heading" className="auth-title">{t('securityTitle')}</h2>

              <ol className="auth-steps">
                <li className="auth-step">
                  <span className="auth-step-num" aria-hidden="true">1</span>
                  <span>{t('mfaStep1')}</span>
                </li>
                <li className="auth-step">
                  <span className="auth-step-num" aria-hidden="true">2</span>
                  <span>{t('mfaStep2')}</span>
                </li>
                <li className="auth-step">
                  <span className="auth-step-num" aria-hidden="true">3</span>
                  <span>{t('mfaStep3')}</span>
                </li>
              </ol>

              {enableError !== null && (
                <Banner tone="problem" announce="assertive" icon={<Warning size={18} />} title={enableError} />
              )}

              <form className="auth-form" onSubmit={(e) => { void onSubmit(e); }} noValidate>
                <Field label={t('appCodeLabel')} error={codeError} required>
                  {(control) => {
                    codeFieldIdRef.current = control.id;
                    return (
                      <CodeInput
                        {...control}
                        size="md"
                        length={CODE_LENGTH}
                        value={code}
                        getDigitLabel={(index, total) => t('codeDigitLabel', { index: index + 1, total })}
                        getValueLabel={(val, total) => t('codeValueLabel', { length: val.length, total })}
                        onChange={(next) => {
                          setCode(next);
                          if (codeError !== null) setCodeError(null);
                        }}
                        onComplete={(full) => { void submitCode(full); }}
                      />
                    );
                  }}
                </Field>

                <div className="auth-actions">
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={enabling}
                    onClick={() => {
                      setSetupData(null);
                      setCode('');
                      setCodeError(null);
                      setEnableError(null);
                      setCopiedSecret(false);
                    }}
                  >
                    {t('laterBtn')}
                  </Button>
                  <Button type="submit" variant="primary" loading={enabling}>
                    {t('enableMfaBtn')}
                  </Button>
                </div>
              </form>
            </div>
          </div>
        </section>
      ) : (
        <Card title={t('securityIntroTitle')} titleLevel={2}>
          <CardText>{t('securityIntroText')}</CardText>
          {setupError !== null && (
            <Banner tone="problem" announce="assertive" icon={<Warning size={18} />} title={setupError} />
          )}
          <div className="auth-actions">
            <Button type="button" variant="primary" loading={setupLoading} onClick={() => { void startSetup(); }}>
              {t('setupMfaBtn')}
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}

export default function SecurityPage() {
  const source = useAuthSource();
  return source === null ? null : <SecurityView source={source} />;
}
