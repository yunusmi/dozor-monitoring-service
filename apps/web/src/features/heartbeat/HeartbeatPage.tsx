import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { CodeBlock } from '@dozor/ui/code-block';
import { EmptyState } from '@dozor/ui/empty-state';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { Eye } from '@phosphor-icons/react/dist/ssr/Eye';
import { EyeSlash } from '@phosphor-icons/react/dist/ssr/EyeSlash';
import { Heartbeat } from '@phosphor-icons/react/dist/ssr/Heartbeat';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { queryKey, useFormat } from '../../app/public';
import { useActor, useAgentsScope } from '../agents/data';
import { ActionError, QueryState } from '../agents/shared';
import { messages, type HeartbeatT } from './messages';
import { CRON_MAX, GRACE_MAX, canEditHeartbeat, hasProblem, scheduleProblems } from './rules';
import { shellWord } from '../agents/install';
import { maskedPingUrl, pingUrl, type HeartbeatCheck, type HeartbeatRun, type HeartbeatSource } from './source';
import { useHeartbeatSource } from './useHeartbeatSource';
import './heartbeat.css';

/** How long a revealed address stays on screen. */
export const REVEAL_MS = 30_000;

function useOrigin(): string {
  return typeof window === 'undefined' ? '' : window.location.origin;
}

function queryTexts(t: HeartbeatT) {
  return { loading: t('loading'), errorTitle: t('loadErrorTitle'), errorText: t('loadErrorText'), retry: t('retry') };
}
function actionTexts(t: HeartbeatT) {
  return { failed: t('actionFailed'), forbidden: t('actionForbidden'), maybe: t('maybeApplied') };
}

type Reveal = { readonly state: 'masked' } | { readonly state: 'loading' } | { readonly state: 'failed' } | { readonly state: 'gone' } | { readonly state: 'shown'; readonly token: string };

/**
 * The ping URL is a secret (Q-42). By default it is masked and nothing but its shape is on the page. "Show" asks for it, the value lives in
 * the state of this component only (not in a query, not in storage), and it is masked again after REVEAL_MS or when the component goes away.
 */
function PingUrl({ source, check }: { source: HeartbeatSource; check: HeartbeatCheck }) {
  const t = messages.useT();
  const origin = useOrigin();
  const [reveal, setReveal] = useState<Reveal>({ state: 'masked' });
  const [copyFailed, setCopyFailed] = useState(false);
  const shown = reveal.state === 'shown';

  useEffect(() => {
    if (!shown) return undefined;
    const timer = setTimeout(() => { setReveal({ state: 'masked' }); }, REVEAL_MS);
    return () => { clearTimeout(timer); };
  }, [shown]);

  const show = (): void => {
    setReveal({ state: 'loading' });
    source.revealToken(check.serviceId, check.id).then(
      (token) => { setReveal(token === null ? { state: 'gone' } : { state: 'shown', token }); },
      () => { setReveal({ state: 'failed' }); },
    );
  };
  const hide = (): void => { setReveal({ state: 'masked' }); setCopyFailed(false); };

  if (!check.hasToken) return <p className="hb-note dz-text-muted">{t('urlHidden')}</p>;
  const url = reveal.state === 'shown' ? pingUrl(origin, reveal.token) : maskedPingUrl(origin);
  const command = `curl -fsS -m 10 ${shellWord(url)}`;
  return (
    <div className="hb-url">
      {reveal.state === 'shown' ? (
        <CodeBlock code={command} label={t('urlLabel')} copyLabel={t('copy')} copiedLabel={t('copied')} onCopyError={() => { setCopyFailed(true); }} />
      ) : (
        <pre className="hb-masked" aria-label={t('urlMasked')}><code>{command}</code></pre>
      )}
      <div className="hb-url-actions">
        {shown ? (
          <Button variant="secondary" icon={<EyeSlash size={16} aria-hidden="true" />} onClick={hide}>{t('urlHide')}</Button>
        ) : (
          <Button variant="secondary" icon={<Eye size={16} aria-hidden="true" />} loading={reveal.state === 'loading'} onClick={show}>{t('urlShow')}</Button>
        )}
        <span className="hb-note dz-text-muted" role="status">
          {reveal.state === 'loading' ? t('urlLoading') : reveal.state === 'shown' ? t('urlRevealed', { sec: REVEAL_MS / 1000 }) : reveal.state === 'gone' ? t('urlGone') : ''}
        </span>
      </div>
      {reveal.state === 'failed' && <p role="alert" className="hb-note">{t('urlFailed')}</p>}
      {copyFailed && <p role="alert" className="hb-note">{t('copyFailed')}</p>}
      <p className="hb-note dz-text-muted">{t('urlSecretNote')}</p>
      <p className="hb-note dz-text-muted">{t('urlVariants')}</p>
    </div>
  );
}

function durationText(t: HeartbeatT, ms: number | null): string {
  if (ms === null) return t('durationNone');
  if (ms < 1000) return t('durationMs', { value: Math.round(ms) });
  if (ms < 60_000) return t('durationSec', { value: Math.round(ms / 100) / 10 });
  return t('durationMin', { value: Math.round(ms / 6000) / 10 });
}

function Runs({ source, check }: { source: HeartbeatSource; check: HeartbeatCheck }) {
  const t = messages.useT();
  const format = useFormat();
  const scope = useAgentsScope();
  const query = useQuery({ queryKey: queryKey(scope, 'checks', check.id, 'heartbeat-runs'), queryFn: ({ signal }) => source.runs(check.id, signal) });
  const list: readonly HeartbeatRun[] = query.data ?? [];
  return (
    <section className="hb-section" aria-labelledby={`hb-runs-${check.id}`}>
      <h2 id={`hb-runs-${check.id}`} className="hb-h2">{t('runsTitle')}</h2>
      <QueryState query={query} texts={{ ...queryTexts(t), errorTitle: t('runsLoadError') }}>
        {list.length === 0 ? (
          <p className="hb-note dz-text-muted">{t('runsEmpty')}</p>
        ) : (
          <div className="hb-scroll" role="region" aria-label={t('runsTitle')} tabIndex={0}>
            <Table className="hb-table" caption={t('runsTitle')}>
              <thead><tr><Th>{t('colTime')}</Th><Th>{t('colResult')}</Th><Th>{t('colDuration')}</Th></tr></thead>
              <tbody>
                {list.map((run) => (
                  <tr key={run.time}>
                    <Td>{format.dateTime(run.time)}</Td>
                    {/* a run that went well is quiet grey text; only a failure is marked */}
                    <Td>{run.ok ? <span className="dz-text-muted">{t('runOk')}</span> : <Tag variant="accent">{t('runFailed')}</Tag>}{!run.ok && run.error !== null && <span className="hb-sub">{run.error}</span>}</Td>
                    <Td className="dz-text-muted">{durationText(t, run.durationMs)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </QueryState>
    </section>
  );
}

function ScheduleForm({ source, check, editable }: { source: HeartbeatSource; check: HeartbeatCheck; editable: boolean }) {
  const t = messages.useT();
  const client = useQueryClient();
  const scope = useAgentsScope();
  const [cron, setCron] = useState(check.cron);
  const [tz, setTz] = useState(check.tz);
  const [grace, setGrace] = useState(String(check.graceMin));
  const [touched, setTouched] = useState(false);
  const [saved, setSaved] = useState(false);
  const problems = scheduleProblems({ cron, tz, grace });
  const save = useMutation({
    mutationFn: () => source.updateSchedule(check.id, { cron: cron.trim(), tz: tz.trim(), graceMin: Number(grace) }),
    // after an unknown outcome the stored schedule is what counts: ask again
    onSettled: () => client.invalidateQueries({ queryKey: queryKey(scope, 'checks') }),
  });
  const cronText = problems.cron === null ? undefined : problems.cron === 'empty' ? t('cronEmpty') : problems.cron === 'tooLong' ? t('cronTooLong', { count: CRON_MAX }) : problems.cron === 'never' ? t('cronNever') : t('cronInvalid');
  const submit = (): void => {
    setTouched(true);
    setSaved(false);
    if (hasProblem(problems) || save.isPending) return;
    save.mutateAsync().then(() => { setSaved(true); }, () => undefined);
  };
  if (!editable) {
    return (
      <div className="hb-readonly">
        <p className="hb-note">{t('summary', { cron: check.cron, tz: check.tz, grace: check.graceMin })}</p>
        <p className="hb-note dz-text-muted">{t('readOnly')}</p>
      </div>
    );
  }
  return (
    <form className="hb-form" noValidate onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <Field label={t('fieldCron')} hint={t('cronHint')} required error={touched ? cronText : undefined}>
        {(control) => <Input {...control} className="hb-mono" autoComplete="off" spellCheck={false} value={cron} onChange={(e) => { setCron(e.target.value); setSaved(false); }} />}
      </Field>
      <Field label={t('fieldTz')} hint={t('tzHint')} required error={touched && problems.tz ? t('tzInvalid') : undefined}>
        {(control) => <Input {...control} autoComplete="off" spellCheck={false} value={tz} onChange={(e) => { setTz(e.target.value); setSaved(false); }} />}
      </Field>
      <Field label={t('fieldGrace')} hint={t('graceHint', { max: GRACE_MAX })} required error={touched && problems.grace ? t('graceInvalid', { max: GRACE_MAX }) : undefined}>
        {(control) => <Input {...control} inputMode="numeric" autoComplete="off" value={grace} onChange={(e) => { setGrace(e.target.value); setSaved(false); }} />}
      </Field>
      <div className="hb-form-actions">
        <Button variant="primary" type="submit" loading={save.isPending}>{t('save')}</Button>
        <span role="status" className="hb-note dz-text-muted">{saved ? t('saved') : ''}</span>
      </div>
      <ActionError error={save.error} texts={actionTexts(t)} />
    </form>
  );
}

function CheckCard({ source, check, name, serviceEnvIds }: { source: HeartbeatSource; check: HeartbeatCheck; name: string; serviceEnvIds: readonly string[] }) {
  const t = messages.useT();
  const actor = useActor();
  const editable = canEditHeartbeat(actor, check, serviceEnvIds);
  return (
    <article className="hb-card" aria-label={t('titleFor', { name })}>
      <section className="hb-section">
        <h2 className="hb-h2">{t('scheduleTitle')}</h2>
        <ScheduleForm source={source} check={check} editable={editable} />
      </section>
      <section className="hb-section">
        <h2 className="hb-h2">{t('urlTitle')}</h2>
        <PingUrl source={source} check={check} />
      </section>
      <Runs source={source} check={check} />
    </article>
  );
}

export function HeartbeatView({ source, serviceId }: { source: HeartbeatSource; serviceId: string }) {
  const t = messages.useT();
  const scope = useAgentsScope();
  const query = useQuery({ queryKey: queryKey(scope, 'checks', serviceId, 'heartbeat'), queryFn: ({ signal }) => source.load(serviceId, signal) });
  const page = query.data;
  return (
    <div className="hb-page">
      <header className="hb-head">
        <h1 className="hb-h1">{page === undefined ? t('title') : t('titleFor', { name: page.serviceName })}</h1>
      </header>
      <p className="hb-note dz-text-muted">{t('intro')}</p>
      <QueryState query={query} texts={queryTexts(t)}>
        {page !== undefined && page.checks.length === 0 ? (
          <EmptyState icon={<Heartbeat size={30} />} title={t('noChecksTitle')} description={t('noChecksText')} />
        ) : (
          page?.checks.map((c) => <CheckCard key={c.id} source={source} check={c} name={page.serviceName} serviceEnvIds={page.serviceEnvIds} />)
        )}
      </QueryState>
    </div>
  );
}

export default function HeartbeatPage() {
  const source = useHeartbeatSource();
  const t = messages.useT();
  const params: Record<string, unknown> = useParams({ strict: false });
  const serviceId = typeof params['serviceId'] === 'string' ? params['serviceId'] : '';
  if (source === null) return null;
  if (serviceId === '') return <Banner tone="problem" title={t('loadErrorTitle')} />;
  return <HeartbeatView source={source} serviceId={serviceId} />;
}
