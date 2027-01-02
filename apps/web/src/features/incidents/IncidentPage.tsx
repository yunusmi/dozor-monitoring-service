import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { Tag } from '@dozor/ui/tag';
import { ArrowFatLineUp } from '@phosphor-icons/react/dist/ssr/ArrowFatLineUp';
import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { Broadcast } from '@phosphor-icons/react/dist/ssr/Broadcast';
import { Check } from '@phosphor-icons/react/dist/ssr/Check';
import { Hand } from '@phosphor-icons/react/dist/ssr/Hand';
import { NotePencil } from '@phosphor-icons/react/dist/ssr/NotePencil';
import { Link, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ErrorScreen, IncidentActions, OfflineBanner, isApiError, useLayout, useSession } from '../../app/public';
import { useNow } from './clock';
import { ChainCard, LastErrorCard } from './Context';
import type { IncidentRecord } from './contract';
import { ConfirmDialog, Failure, NoteDialog, StatusPageDialog } from './Dialogs';
import { EscalationCard } from './Escalation';
import { Events } from './Events';
import { useIncidentWords } from './labels';
import { messages } from './messages';
import { sameId, usePeople } from './people';
import { incidentLabel, looksLikeId, str } from './present';
import { allowedActions } from './rules';
import type { IncidentsSource } from './source';
import { SummaryCard } from './Summary';
import { cleanForDisplay } from './text';
import { useIncidentActions, type ActionKind } from './useActions';
import { DENIED, useIncidentGraph, useLastResults, useRootCheckKind } from './useContextData';
import { useIncidentDetail, useMoreEvents, type ServerProblem } from './useIncidents';
import { useIncidentsSource } from './useSource';
import './incidents.css';

/** Stands in for the incident while it loads: no service and no check, so the graph and the results are not asked for. */
const NO_INCIDENT: Pick<IncidentRecord, 'env_id' | 'root_service_id' | 'root_check_id' | 'status' | 'started_at' | 'resolved_at'> = {
  env_id: '', root_service_id: null, root_check_id: null, status: 'resolved', started_at: '', resolved_at: null,
};

type Dialogs = { kind: 'escalate' | 'resolve' | 'note' } | { kind: 'status'; message: string } | null;
type Feedback = { kind: 'ok'; text: string } | { kind: 'fail'; problem: ServerProblem } | null;

/** A2 on a wide screen, W4 on a phone (the actions stick to the bottom, see IncidentActions), N2 as the summary card. */
export function IncidentView({ source, incidentId }: { source: IncidentsSource; incidentId: string }) {
  const t = messages.useT();
  const { company, snapshot } = useSession();
  const userId = snapshot.user.id;
  const words = useIncidentWords(userId);
  const narrow = useLayout() === 'narrow';
  const valid = looksLikeId(incidentId);
  const query = useIncidentDetail(source, incidentId, valid);
  const detail = query.data;
  const more = useMoreEvents(source, detail);
  const people = usePeople(source, userId);
  // the hooks run before the incident is there: a placeholder record keeps them off until it is (no service, no check)
  const graph = useIncidentGraph(source, detail ?? NO_INCIDENT);
  const results = useLastResults(source, detail ?? NO_INCIDENT);
  // read only while the last error is a denial (T-432)
  const checkKind = useRootCheckKind(source, detail ?? NO_INCIDENT, results);
  const graphData = graph.data === DENIED ? undefined : graph.data;
  const serviceName = useMemo(() => {
    const names = new Map((graphData?.nodes ?? []).map((n) => [n.id.toLowerCase(), cleanForDisplay(n.name, 120)] as const));
    return (id: string): string | null => names.get(id.toLowerCase()) ?? null;
  }, [graphData]);
  const actions = useIncidentActions(source, incidentId);
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [confirmProblem, setConfirmProblem] = useState<ServerProblem | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [focusHeading, setFocusHeading] = useState(0);
  const feedbackId = useId();
  const open = detail !== undefined && detail.status !== 'resolved';
  const now = useNow(15_000, open);

  // the button that was pressed may be gone with the action (ack, resolve): the heading is the next honest place for the focus
  useEffect(() => {
    if (focusHeading > 0) heading.current?.focus();
  }, [focusHeading]);

  const refetch = query.refetch;
  const onDue = useCallback(() => { void refetch(); }, [refetch]);
  const envInScope = detail !== undefined && (company?.environments ?? []).some((e) => e.id === detail.env_id);
  const allowed = useMemo(() => allowedActions(detail?.status ?? '', company?.role, { unrestrictedScope: company?.unrestrictedScope, envInScope }), [detail?.status, company?.role, company?.unrestrictedScope, envInScope]);

  if (!valid) return <ErrorScreen kind="notFound" entity="incident" backTo="/incidents" />;
  if (query.isError && detail === undefined) {
    if (isApiError(query.error, 'not_found') || (isApiError(query.error) && query.error.status === 404)) return <ErrorScreen kind="notFound" entity="incident" backTo="/incidents" />;
    if (isApiError(query.error) && (query.error.status === 403 || query.error.code === 'forbidden')) return <ErrorScreen kind="forbidden" />;
    return <ErrorScreen kind="server" error={query.error} headingLevel={2} onRetry={() => { void refetch(); }} />;
  }
  if (detail === undefined) return <p role="status" aria-busy="true" className="inc-quiet inc-pad">{t('loadingOne')}</p>;

  const label = incidentLabel(detail.number);
  const status = words.status(detail);
  const lasted = words.lasted(detail, now);
  const mine = sameId(detail.acked_by, userId);
  const lastStatusPage = [...more.events].reverse().find((e) => e.type === 'status_page');
  const checks = new Set(detail.alerts.map((a) => a.check_id)).size;
  const times = detail.alerts.reduce((sum, a) => sum + a.count, 0);
  const anyAction = allowed.ack || allowed.resolve || allowed.statusPage;

  const finish = (kind: ActionKind, outcome: Awaited<ReturnType<typeof actions.run>>): void => {
    if (outcome === null) return;
    if (outcome.ok) {
      setFeedback({ kind: 'ok', text: t(kind === 'ack' ? 'doneAck' : kind === 'escalate' ? 'doneEscalate' : 'doneResolve') });
      setDialog(null);
      setConfirmProblem(null);
      setFocusHeading((n) => n + 1);
      return;
    }
    // a confirmation stays open to show its own failure; a direct action (ack) shows it on the page
    if (dialog?.kind === 'escalate' || dialog?.kind === 'resolve') setConfirmProblem(outcome.problem);
    else setFeedback({ kind: 'fail', problem: outcome.problem });
  };
  const run = (kind: ActionKind): void => { void actions.run(kind, kind === 'escalate' ? detail.escalation_level : undefined).then((outcome) => { finish(kind, outcome); }); };
  const closeDialog = (): void => { setDialog(null); setConfirmProblem(null); };
  const written = (key: 'doneNote' | 'doneStatus'): void => { setDialog(null); setFeedback({ kind: 'ok', text: t(key) }); void actions.refresh(); };

  const escalateButton = allowed.escalate && !narrow
    ? <Button variant="secondary" icon={<ArrowFatLineUp size={16} aria-hidden="true" />} onClick={() => { setConfirmProblem(null); setDialog({ kind: 'escalate' }); }}>{t('actEscalate')}</Button>
    : null;

  return (
    <div className="inc-page">
      <OfflineBanner dataAt={query.dataUpdatedAt === 0 ? undefined : new Date(query.dataUpdatedAt)} onRetry={() => { void refetch(); }} />
      <header className="inc-head">
        <nav aria-label={t('back')} className="inc-crumbs">
          <Link to="/incidents" className="inc-back"><ArrowLeft size={16} aria-hidden="true" />{t('back')}</Link>
          <span aria-hidden="true" className="inc-sep">/</span>
          <span className="inc-crumb-now" aria-current="page">{label}</span>
        </nav>
        {anyAction && (
          <IncidentActions>
            {allowed.ack && <Button variant="secondary" size={narrow ? 'lg' : 'md'} icon={<Hand size={16} aria-hidden="true" />} loading={actions.busy === 'ack'} onClick={() => { run('ack'); }}>{t('actAck')}</Button>}
            {allowed.statusPage && <Button variant={narrow ? 'secondary' : 'ghost'} size={narrow ? 'lg' : 'md'} icon={<Broadcast size={16} aria-hidden="true" />} onClick={() => { setDialog({ kind: 'status', message: '' }); }}>{t(narrow ? 'actStatusShort' : 'actStatusPage')}</Button>}
            {escalateButton}
            {allowed.resolve && <Button variant="primary" size={narrow ? 'lg' : 'md'} icon={<Check size={16} aria-hidden="true" />} loading={actions.busy === 'resolve'} onClick={() => { setConfirmProblem(null); setDialog({ kind: 'resolve' }); }}>{t('actResolve')}</Button>}
          </IncidentActions>
        )}
      </header>

      <div id={feedbackId} role="status" className="inc-feedback">{feedback?.kind === 'ok' ? feedback.text : ''}</div>
      {feedback?.kind === 'fail' && <Failure problem={feedback.problem} />}
      {query.isError && <p className="inc-quiet">{t('refreshFailed')}</p>}
      {!anyAction && company !== null && !allowed.note && <p className="inc-quiet">{t('readOnlyNote')}</p>}

      <div className="inc-body">
        <div className="inc-main">
          <div className="inc-tags-row">
            <Tag variant="outline">{words.severity(detail.severity)}</Tag>
            <Tag variant={status.kind}>{status.text}</Tag>
            {lasted !== null && <Tag variant="neutral">{lasted}</Tag>}
            {detail.manual && <Tag variant="neutral">{t('tagManual')}</Tag>}
            {mine && detail.status !== 'acknowledged' && <Tag variant="accent">{t('tagYouLead')}</Tag>}
          </div>
          <h1 ref={heading} tabIndex={-1} className="inc-title">{detail.title}</h1>
          {detail.acked_by !== null && !mine && <p className="inc-lead">{t('leadOwner', { name: people.owner(detail.acked_by) })}</p>}

          <section aria-labelledby={`${feedbackId}-tl`}>
            <div className="inc-section-head">
              <h2 id={`${feedbackId}-tl`} className="inc-h2">{t('timeline')}</h2>
              {allowed.note && <Button variant="ghost" icon={<NotePencil size={16} aria-hidden="true" />} onClick={() => { setDialog({ kind: 'note' }); }}>{t('actNote')}</Button>}
            </div>
            {more.events.length === 0 ? <p className="inc-quiet">{t('noEvents')}</p> : <Events events={more.events} number={detail.number} userId={userId} who={people.who} serviceName={serviceName} />}
            {more.hasMore && (
              <div className="inc-more">
                <Button variant="secondary" loading={more.loading} onClick={() => { void more.loadMore(); }}>{t('moreEvents')}</Button>
                {more.failed && <span role="alert" className="inc-quiet">{t('moreEventsFailed')}</span>}
              </div>
            )}
          </section>
        </div>

        <aside className="inc-side">
          <ChainCard incident={detail} events={more.events} graph={graph} />
          <LastErrorCard incident={detail} results={results} kind={checkKind} />
          <EscalationCard
            incident={detail}
            onDue={onDue}
            canEscalate={allowed.escalate}
            escalate={narrow && allowed.escalate ? { onClick: () => { setConfirmProblem(null); setDialog({ kind: 'escalate' }); }, busy: actions.busy === 'escalate' } : undefined}
          />
          <Card kicker={t('spTitle')} className="inc-card">
            {lastStatusPage === undefined ? (
              <p className="inc-quiet">{t('spNever')}</p>
            ) : (
              <div className="inc-sp">
                <span>{str(lastStatusPage.data, 'message') ?? t('evStatusPage')}</span>
                <span className="inc-quiet">{words.time(lastStatusPage.at)}</span>
              </div>
            )}
          </Card>
          {detail.has_postmortem && (
            <Card kicker={t('pmTitle')} className="inc-card">
              {/* the path of the postmortem feature (features/postmortem/feature.ts); not exported from app/public.ts, so built here from the id */}
              <Link to={`/incidents/${encodeURIComponent(detail.id)}/postmortem`} className="inc-back">{t('pmOpen')}</Link>
            </Card>
          )}
          <SummaryCard raw={detail.ai_summary} onStatusText={allowed.statusPage ? (text) => { setDialog({ kind: 'status', message: text }); } : undefined} />
          {detail.alerts.length > 0 && (
            <Card kicker={t('alertsTitle')} className="inc-card">
              <p className="inc-quiet">{t('alertsTimes', { count: times })} {t('alertsChecks', { count: checks })}</p>
            </Card>
          )}
        </aside>
      </div>

      {dialog?.kind === 'escalate' && (
        <ConfirmDialog kind="escalate" label={label} busy={actions.busy === 'escalate'} problem={confirmProblem} onClose={closeDialog} onConfirm={() => { run('escalate'); }} />
      )}
      {dialog?.kind === 'resolve' && (
        <ConfirmDialog kind="resolve" label={label} busy={actions.busy === 'resolve'} problem={confirmProblem} onClose={closeDialog} onConfirm={() => { run('resolve'); }} />
      )}
      {dialog?.kind === 'note' && (
        <NoteDialog source={source} incidentId={detail.id} label={label} onClose={closeDialog} onStale={() => { void actions.refresh(); }} onDone={() => { written('doneNote'); }} />
      )}
      {dialog?.kind === 'status' && (
        <StatusPageDialog source={source} incidentId={detail.id} label={label} initialMessage={dialog.message} onClose={closeDialog} onStale={() => { void actions.refresh(); }} onDone={() => { written('doneStatus'); }} />
      )}
    </div>
  );
}

function Page() {
  const source = useIncidentsSource();
  const params: Record<string, unknown> = useParams({ strict: false });
  const incidentId = typeof params['incidentId'] === 'string' ? params['incidentId'] : '';
  if (source === null) return null;
  return <IncidentView source={source} incidentId={incidentId} />;
}

export default Page;
