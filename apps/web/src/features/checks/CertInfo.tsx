import { useQuery } from '@tanstack/react-query';
import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { Progress } from '@dozor/ui/progress';
import { Tag } from '@dozor/ui/tag';
import { LockSimple } from '@phosphor-icons/react/dist/ssr/LockSimple';
import { isAbort, isApiError, queryKey, useFormat, useSession } from '../../app/public';
import type { LatestResultSource } from './allSource';
import { barPercent, certView, isProblem, type CertLevel, type CertProblem, type CertView, type ResultReading, type Thresholds } from './cert';
import { messages } from './messages';
import type { MessageKey } from './model';
import type { CertReading } from '../services/source';

type T = ReturnType<typeof messages.useT>;
type Format = ReturnType<typeof useFormat>;
export type CertTone = 'quiet' | 'warn' | 'bad';

const TONE: Readonly<Record<CertLevel | 'failed', CertTone>> = { ok: 'quiet', warning: 'warn', critical: 'bad', failed: 'bad' };
/** Healthy is grey; a warning the dimmer accent, critical and a failure the accent (as K4 of services, SslTab). */
export const LEVEL_TAG = { ok: 'neutral', warning: 'accent-2', critical: 'accent', failed: 'accent' } as const;

const dateOf = (f: Format, iso: string): string => f.date(iso, { day: 'numeric', month: 'short', year: 'numeric' });

/** The days left as the mockup writes them ("75 дней"), or "expired". */
export const daysText = (t: T, daysLeft: number): string => (daysLeft < 0 ? t('certExpired') : t('certDays', { count: daysLeft }));

/** The words of each certificate problem the SSL checker reports (cert.ts CERT_PROBLEMS). */
const PROBLEM_KEY: Readonly<Record<CertProblem, MessageKey>> = {
  expired: 'certProblemExpired',
  not_yet_valid: 'certProblemNotYetValid',
  dates_unreadable: 'certProblemDatesUnreadable',
  chain_too_long: 'certProblemChainTooLong',
  self_signed: 'certProblemSelfSigned',
  untrusted: 'certProblemUntrusted',
  host_mismatch: 'certProblemHostMismatch',
  tls_version_old: 'certProblemTlsOld',
};

/** How a result stands in words: a certificate problem by its own text, a failure that is not about the certificate with its text as data. */
export function resultText(t: T, reading: ResultReading): string {
  if (reading.problem !== null) {
    const words = t(PROBLEM_KEY[reading.problem]);
    return reading.detail === null ? words : t('certProblemWithCode', { problem: words, code: reading.detail });
  }
  switch (reading.level) {
    case 'ok': return t('certOk');
    case 'warning': return t('certWarning');
    case 'critical': return t('certCritical');
    default: return reading.detail === null ? t('certFailedPlain') : t('certFailed', { error: reading.detail });
  }
}

/** The quiet line of K4 under the host: issuer and expiry date from a reading, or how the newest result stands. */
export function certTexts(t: T, f: Format, view: CertView): { readonly days: string | null; readonly meta: string; readonly tone: CertTone } {
  switch (view.source) {
    case 'cert':
      return {
        days: daysText(t, view.daysLeft),
        meta: [view.issuer, t('certUntil', { date: dateOf(f, view.expiresAt) })].filter((x): x is string => x !== null && x !== '').join(' · '),
        tone: TONE[view.level],
      };
    case 'result':
      return { days: null, meta: resultText(t, view), tone: TONE[view.level] };
    default:
      return { days: null, meta: t('certNoReading'), tone: 'quiet' };
  }
}

export interface CertEnv {
  readonly id: string;
  readonly name: string;
}

export interface CertPanelProps {
  readonly source: LatestResultSource;
  readonly checkId: string;
  /** `host` or `host:port` of the check (data, never translated). */
  readonly target: string;
  /** The environments the check runs in now. */
  readonly envs: readonly CertEnv[];
  /** Where the check runs from now (`fra`, `agent:<id>`): only these locations speak. */
  readonly runFrom: readonly string[];
  readonly thresholds: Thresholds | null;
  /** The clock (tests inject it). */
  readonly nowMs: number;
  /**
   * T-350: a certificate reading (issuer, expiry) once the API serves one. No production caller today (the API sends no `cert`, a GAP);
   * without it only the results speak.
   */
  readonly cert?: CertReading | null;
}

const retryRead = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

/** K4 on the page of a saved SSL check: one card per environment with what the API serves about its certificate. */
export function CertPanel({ source, checkId, target, envs, runFrom, thresholds, nowMs, cert = null }: CertPanelProps) {
  const t = messages.useT();
  return (
    <section className="chk-cert" aria-labelledby="chk-cert-title">
      <h2 id="chk-cert-title" className="chk-kicker">{t('certTitle')}</h2>
      {envs.length === 0 ? (
        <p className="chk-quiet" role="note">{t('certNoEnvs')}</p>
      ) : (
        <ul className="chk-cert-list" aria-label={t('certListLabel')}>
          {envs.map((env) => (
            <li key={env.id}>
              <CertCard source={source} checkId={checkId} target={target} env={env} runFrom={runFrom} thresholds={thresholds} nowMs={nowMs} cert={cert} />
            </li>
          ))}
        </ul>
      )}
      {thresholds !== null && <p className="chk-quiet">{t('certThresholds', { warn: thresholds.warnDays, crit: thresholds.critDays })}</p>}
    </section>
  );
}

function CertCard({ source, checkId, target, env, runFrom, thresholds, nowMs, cert = null }: Omit<CertPanelProps, 'envs'> & { readonly env: CertEnv }) {
  const t = messages.useT();
  const f = useFormat();
  const { company } = useSession();
  const query = useQuery({
    queryKey: queryKey({ orgId: company?.id ?? '', envId: env.id }, 'checks', 'latest', checkId, runFrom.join('+')),
    queryFn: ({ signal }) => source.latest(checkId, env.id, signal, runFrom),
    retry: retryRead,
  });
  const view = query.data === undefined ? null : certView(cert, thresholds, query.data, nowMs);
  const texts = view === null ? null : certTexts(t, f, view);
  const problem = view !== null && isProblem(view);
  const days = view?.source === 'cert' ? view.daysLeft : null;
  return (
    <Card className="chk-cert-card" problem={problem}>
      <div className="chk-cert-head">
        <LockSimple size={16} aria-hidden="true" className={problem ? 'chk-cert-icon-bad' : 'chk-cert-icon'} />
        <span className="chk-cert-host">
          <span className="chk-mono">{target}</span>
          <span className="chk-quiet">{env.name}</span>
        </span>
        {view?.source === 'cert' && texts !== null && texts.days !== null && <Tag variant={LEVEL_TAG[view.level]} className="chk-cert-level">{texts.days}</Tag>}
      </div>
      {days !== null && <Progress value={barPercent(days)} label={daysText(t, days)} className={`chk-cert-bar chk-cert-bar-${texts?.tone ?? 'quiet'}`} />}
      {query.isPending && <p className="chk-quiet" role="status" aria-busy="true">{t('certReading')}</p>}
      {query.isError && (
        <p className="chk-quiet chk-inline" role="alert">
          {t('certErrorText')} <Button variant="ghost" onClick={() => { void query.refetch(); }}>{t('certRetry')}</Button>
        </p>
      )}
      {texts !== null && (
        <p className={`chk-cert-meta chk-cert-${texts.tone}`}>
          {texts.meta}
          {view?.source === 'result' && <span className="chk-quiet"> · {t('certAt', { date: f.dateTime(view.at) })}</span>}
        </p>
      )}
    </Card>
  );
}
