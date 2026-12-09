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
import { challengeIsFor, CNAME_TARGET, type DnsChallengeRow, type PageRow, type StatusPagesSource } from './source';

type Failure = 'verifyFail' | 'verifyMaybe' | 'verifyTaken' | 'verifyForbidden' | null;

/** The custom domain field; in the mockup it stands next to the name. Admins and the owner change it (rbac `status_page.domain`). */
export function DomainField({ value, onChange, error, canEdit, canDomain }: {
  value: string;
  onChange: (v: string) => void;
  error: DraftErrorKey | undefined;
  canEdit: boolean;
  canDomain: boolean;
}) {
  const t = messages.useT();
  return (
    <Field label={t('fieldDomain')} hint={canEdit && !canDomain ? t('hintDomainRole') : t('hintDomain')} {...(error !== undefined ? { error: t(error) } : {})}>
      {(c) => <Input {...c} value={value} disabled={!canDomain} maxLength={253} autoComplete="off" spellCheck={false} placeholder={t('placeholderDomain')} onChange={(e) => { onChange(e.target.value); }} />}
    </Field>
  );
}

/**
 * The state of the saved custom domain (none, pending, verified, failed), the DNS records the customer must publish and the check. The TXT
 * proof comes with the page answer (T-273); after a check, the answer of the check is used when the page has none (an older server).
 */
export function DomainStatus({ source, page, value, state, canVerify, onVerified, onFailedChange, onStale }: {
  source: StatusPagesSource;
  page: PageRow;
  /** The domain in the draft: while it differs from the saved one, the saved state is not shown. */
  value: string;
  state: DomainState;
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
  // the record of the last check; shown only while it names the page's current domain (after the domain changes it is never shown)
  const [checked, setChecked] = useState<DnsChallengeRow | null>(null);
  const [note, setNote] = useState('');
  const edited = normalizeDomain(value) !== (page.customDomain ?? '');
  const challenge = page.domainChallenge ?? (checked !== null && page.customDomain !== null && challengeIsFor(checked.name, page.customDomain) ? checked : null);

  const verify = (): void => {
    if (busy || page.customDomain === null) return;
    const domain = page.customDomain;
    setBusy(true);
    setFailure(null);
    setNote('');
    source.verifyDomain(page.id, action.key()).then(
      (out) => {
        action.settle();
        setBusy(false);
        // the same name check as the page answer: a record of another domain is dropped
        setChecked(out.challenge !== null && challengeIsFor(out.challenge.name, domain) ? out.challenge : null);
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

  const icon = state === 'verified' ? <CheckCircle size={14} aria-hidden="true" /> : state === 'failed' ? <WarningCircle size={14} aria-hidden="true" /> : <Clock size={14} aria-hidden="true" />;
  const open = state !== 'none' && !edited && state !== 'verified';
  return (
    <div className="status-domain">
      {edited ? (
        <p className="status-domain-line">{t('domainUnsaved')}</p>
      ) : (
        state !== 'none' && (
          <p className={state === 'failed' ? 'status-domain-line status-domain-problem' : 'status-domain-line'} data-state={state}>
            {icon}
            <span>{t(state === 'verified' ? 'domainVerified' : state === 'failed' ? 'domainFailed' : 'domainPending', { target: CNAME_TARGET })}</span>
          </p>
        )
      )}
      {open && <p className="status-domain-sub dz-text-muted">{t('hintApex')}</p>}
      {open && (
        <dl className="status-dns">
          <dt>{t('dnsRecord')}</dt>
          <dd><code>{`CNAME  ${page.customDomain ?? ''}  →  ${CNAME_TARGET}`}</code></dd>
          <dt>{t('dnsChallenge')}</dt>
          <dd>{challenge === null ? <span className="dz-text-muted">{t('dnsChallengeLater')}</span> : <code>{`TXT  ${challenge.name}  ${challenge.content}`}</code>}</dd>
        </dl>
      )}
      {canVerify && open && (
        <div>
          <Button variant="secondary" loading={busy} onClick={verify}>{t('verifyDomain')}</Button>
        </div>
      )}
      <p role="status" className="dz-sr-only">{note}</p>
      {failure !== null && <p role="alert" className="status-domain-line status-domain-problem"><WarningCircle size={14} aria-hidden="true" /><span>{t(failure)}</span></p>}
    </div>
  );
}
