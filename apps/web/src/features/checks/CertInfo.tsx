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

/** At most this many names of a certificate are written out on the line; the rest are counted. */
export const SAN_SHOWN = 3;

/** The names of a certificate as the mockup writes them (`SAN: gateway, *.gateway`), or null when the server did not serve them. */
export function sanText(t: T, san: readonly string[] | null): string | null {
  if (san === null || san.length === 0) return null;
  const names = san.slice(0, SAN_SHOWN).join(', ');
  return san.length > SAN_SHOWN ? t('certSanMore', { names, count: san.length - SAN_SHOWN }) : t('certSan', { names });
}

/** The protocol as the mockup writes it (`TLS 1.3`); a name of another shape (`SSLv3`) is shown as served (data). */
export function tlsText(tls: string | null): string | null {
  if (tls === null) return null;
  const match = /^TLSv(\d(?:\.\d)?)$/.exec(tls);
  return match?.[1] === undefined ? tls : `TLS ${match[1]}`;
}

/** The quiet line of K4 under the host: issuer, expiry, names and protocol from the served certificate, or how the newest result stands. */
export interface CertTexts {
  readonly days: string | null;
  /** About the certificate itself (or the result, without one). */
  readonly meta: string;
  /** The words of a newer, worse result beside a served certificate: a line of its own with its own time. */
  readonly problem: string | null;
  readonly tone: CertTone;
}

export function certTexts(t: T, f: Format, view: CertView): CertTexts {
  switch (view.source) {
    case 'cert':
      return {
        days: daysText(t, view.daysLeft),
        meta: [view.issuer, t('certUntil', { date: dateOf(f, view.expiresAt) }), sanText(t, view.san), tlsText(view.tls)]
          .filter((x): x is string => x !== null && x !== '')
          .join(' · '),
        problem: view.problem === null ? null : resultText(t, view.problem),
        tone: TONE[view.level],
      };
    case 'result':
      return { days: null, meta: resultText(t, view), problem: null, tone: TONE[view.level] };
    default:
      return { days: null, meta: t('certNoReading'), problem: null, tone: 'quiet' };
  }
}

/** One line of the G1 row (no times there): the certificate, then the words of a worse result. */
export const rowCertText = (texts: CertTexts): string => [texts.meta, texts.problem].filter((x): x is string => x !== null && x !== '').join(' · ');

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
}

const retryRead = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

/** K4 on the page of a saved SSL check: one card per environment with what the API serves about its certificate. */
export function CertPanel({ source, checkId, target, envs, runFrom, thresholds }: CertPanelProps) {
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
              <CertCard source={source} checkId={checkId} target={target} env={env} runFrom={runFrom} thresholds={thresholds} />
            </li>
          ))}
        </ul>
      )}
      {thresholds !== null && <p className="chk-quiet">{t('certThresholds', { warn: thresholds.warnDays, crit: thresholds.critDays })}</p>}
    </section>
  );
}

function CertCard({ source, checkId, target, env, runFrom, thresholds }: Omit<CertPanelProps, 'envs'> & { readonly env: CertEnv }) {
  const t = messages.useT();
  const f = useFormat();
  const { company } = useSession();
  const query = useQuery({
    queryKey: queryKey({ orgId: company?.id ?? '', envId: env.id }, 'checks', 'latest', checkId, runFrom.join('+')),
    queryFn: ({ signal }) => source.latest(checkId, env.id, signal, runFrom),
    retry: retryRead,
  });
  const view = query.data === undefined ? null : certView(query.data.cert, thresholds, query.data.result);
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
          {view !== null && view.source !== 'none' && <span className="chk-quiet"> · {t('certAt', { date: f.dateTime(view.at) })}</span>}
        </p>
      )}
      {/* a newer result that says worse than the certificate: its words with its own time, never under the certificate's time */}
      {texts !== null && texts.problem !== null && view?.source === 'cert' && view.problemAt !== null && (
        <p className={`chk-cert-meta chk-cert-${texts.tone}`}>
          {texts.problem}
          <span className="chk-quiet"> · {t('certAt', { date: f.dateTime(view.problemAt) })}</span>
        </p>
      )}
    </Card>
  );
}
