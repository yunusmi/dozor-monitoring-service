import { Button } from '@dozor/ui/button';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { CheckCircle } from '@phosphor-icons/react/dist/ssr/CheckCircle';
import { Clock } from '@phosphor-icons/react/dist/ssr/Clock';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { useState } from 'react';
import { isApiError, useActionKey } from '../../app/public';
import type { DomainState } from './domain';
import { normalizeDomain, type DraftErrorKey } from './draft';
import { messages } from './messages';
import { CNAME_TARGET, type DnsChallengeRow, type PageRow, type StatusPagesSource } from './source';

type Failure = 'verifyFail' | 'verifyMaybe' | 'verifyTaken' | 'verifyForbidden' | null;

/** The custom domain: the field, the CNAME the customer must set and the state of the check (none, pending, verified, failed). */
export function DomainPanel({ source, page, value, onChange, error, state, canEdit, canVerify, onVerified, onFailedChange, onStale }: {
  source: StatusPagesSource;
  page: PageRow;
  value: string;
  onChange: (v: string) => void;
  error: DraftErrorKey | undefined;
  state: DomainState;
  canEdit: boolean;
  canVerify: boolean;
  /** The server answered; the page it reports (or the old one) is refreshed by the parent. */
  onVerified: (verified: boolean) => void;
  onFailedChange: (failed: boolean) => void;
  onStale: () => void;
}) {
  const t = messages.useT();
  const action = useActionKey();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure>(null);
  const [challenge, setChallenge] = useState<DnsChallengeRow | null>(null);
  const [note, setNote] = useState('');
  const edited = normalizeDomain(value) !== (page.customDomain ?? '');

  const verify = (): void => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    setNote('');
    source.verifyDomain(page.id, action.key()).then(
      (out) => {
        action.settle();
        setBusy(false);
        setChallenge(out.challenge);
        onFailedChange(!out.verified);
        onVerified(out.verified);
        setNote(out.verified ? t('verifyOkNote') : t('verifyNoProofNote'));
      },
      (e: unknown) => {
        action.settle(e);
        setBusy(false);
        const maybe = !isApiError(e) || e.status >= 500 || e.status === 408 || e.mayHaveBeenApplied || e.code === 'invalid_response';
        if (maybe) onStale();
        setFailure(isApiError(e) && e.code === 'conflict' ? 'verifyTaken' : isApiError(e) && e.code === 'forbidden' ? 'verifyForbidden' : maybe ? 'verifyMaybe' : 'verifyFail');
      },
    );
  };

  const icon = state === 'verified' ? <CheckCircle size={16} aria-hidden="true" /> : state === 'failed' ? <WarningCircle size={16} aria-hidden="true" /> : <Clock size={16} aria-hidden="true" />;
  return (
    <div className="status-domain">
      <Field label={t('fieldDomain')} hint={canEdit && !canVerify ? t('hintDomainRole') : t('hintDomain')} {...(error !== undefined ? { error: t(error) } : {})}>
        {(c) => <Input {...c} value={value} disabled={!canVerify} maxLength={253} autoComplete="off" spellCheck={false} placeholder={t('placeholderDomain')} onChange={(e) => { onChange(e.target.value); }} />}
      </Field>
      {edited ? (
        <p className="status-domain-line dz-text-muted">{t('domainUnsaved')}</p>
      ) : (
        state !== 'none' && (
          <div className={state === 'failed' ? 'status-domain-line status-domain-problem' : 'status-domain-line'} data-state={state}>
            {icon}
            <span>{t(state === 'verified' ? 'domainVerified' : state === 'failed' ? 'domainFailed' : 'domainPending', { target: CNAME_TARGET })}</span>
          </div>
        )
      )}
      {state !== 'none' && !edited && state !== 'verified' && (
        <p className="status-domain-sub dz-text-muted">{t('hintApex')}</p>
      )}
      {state !== 'none' && !edited && state !== 'verified' && (
        <dl className="status-dns">
          <dt>{t('dnsRecord')}</dt>
          <dd><code>{`CNAME  ${page.customDomain ?? ''}  →  ${CNAME_TARGET}`}</code></dd>
          {challenge !== null && (
            <>
              <dt>{t('dnsChallenge')}</dt>
              <dd><code>{`TXT  ${challenge.name}  ${challenge.content}`}</code></dd>
            </>
          )}
        </dl>
      )}
      {state === 'verified' && !edited && (
        <p className="status-domain-sub dz-text-muted">{t('domainVerifiedSub', { target: CNAME_TARGET })}</p>
      )}
      {canVerify && state !== 'none' && state !== 'verified' && !edited && (
        <div>
          <Button variant="secondary" loading={busy} onClick={verify}>{t('verifyDomain')}</Button>
        </div>
      )}
      <p role="status" className="dz-sr-only">{note}</p>
      {failure !== null && <p role="alert" className="status-domain-line status-domain-problem"><WarningCircle size={16} aria-hidden="true" /><span>{t(failure)}</span></p>}
    </div>
  );
}
