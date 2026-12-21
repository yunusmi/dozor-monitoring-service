import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Tag } from '@dozor/ui/tag';
import { PaperPlaneTilt } from '@phosphor-icons/react/dist/ssr/PaperPlaneTilt';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isAbort, queryKey, useCompanyScope } from '../../app/public';
import { ChannelDialog } from '../alerting/ChannelDialog';
import { messages as alertingMessages } from '../alerting/messages';
import { isForbidden, readSaveProblem, useRights } from '../alerting/problems';
import type { AlertingSource, ChannelView } from '../alerting/source';
import { messages } from './messages';
import { useFocusOnMount } from './focus';
import { RoutesFull, routeCriticalTo } from './routing';
// the channel dialog of the settings is styled by the alerting stylesheet, which only its own pages load otherwise
import '../alerting/alerting.css';

/** The longest reason of a failed test shown (the server's own sentence, shown as data). */
const REASON_MAX = 300;

const readRetry = (n: number, e: unknown): boolean => !isAbort(e) && !isForbidden(e) && n < 1;

/** A telegram channel without its own bot token goes through the shared Dozor bot, whose test never sends (Q-114). Same rule as G3. */
const usesSharedBot = (c: ChannelView): boolean => c.config.type === 'telegram' && c.config.botToken === null;

type RouteFailure = 'full' | 'forbidden' | 'other' | 'unknown';
const routeFailureOf = (e: unknown): RouteFailure => (e instanceof RoutesFull ? 'full' : readSaveProblem(e).kind);
const ROUTE_FAILURE_TEXT = { full: 'notifyRouteFull', forbidden: 'notifyRouteForbidden', other: 'notifyRouteFailed', unknown: 'notifyRouteUnknown' } as const;

/**
 * Step 4: where alerts go. The company channels (`GET /channels`), a new one through the dialog of the notification settings (G3,
 * `POST /channels`, admin per Q-54 provisional) and a test alert per channel (`POST /channels/{id}/test`). A channel added here gets
 * critical incidents (`GET` + `PUT /routes`, routing.ts; owner answer to the T-244 question); every other route stays in the settings.
 * Adding is locked while that write runs, so two writes of the whole matrix from this screen never race. The whole step may be skipped.
 */
export function NotifyStep({ channels: source, onFinish }: { channels: AlertingSource; onFinish: () => void }) {
  const t = messages.useT();
  // the words of a test are those of the notification settings (G3): one wording for the same action
  const ta = alertingMessages.useT();
  const heading = useFocusOnMount<HTMLHeadingElement>();
  const scope = useCompanyScope();
  const { canEdit } = useRights('admin');
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState('');
  const [reason, setReason] = useState('');
  const list = useQuery({ queryKey: queryKey(scope, 'channels'), queryFn: ({ signal }) => source.listChannels(signal), retry: readRetry });
  const client = useQueryClient();
  const routesKey = queryKey(scope, 'routes');
  const route = useMutation({
    mutationFn: (c: { readonly id: string; readonly name: string }) => routeCriticalTo(source, c.id),
    // the notification settings read the same key: they show the new pair without asking again
    onSuccess: (next) => { client.setQueryData(routesKey, next); },
    onError: async () => { await client.invalidateQueries({ queryKey: routesKey }); },
  });
  let routeText = '';
  let routeHint = false;
  let routeRetry = false;
  if (route.variables !== undefined) {
    const name = route.variables.name;
    if (route.isPending) routeText = t('notifyRouting', { name });
    else if (route.isSuccess) routeText = t('notifyRouted', { name });
    else if (route.isError) {
      const failure = routeFailureOf(route.error);
      routeText = t(ROUTE_FAILURE_TEXT[failure], { name });
      // "unknown" already says where to look; a refusal or a full matrix is not helped by asking again
      routeHint = failure !== 'unknown';
      routeRetry = failure === 'other' || failure === 'unknown';
    }
  }

  const test = useMutation({
    mutationFn: (c: ChannelView) => source.testChannel(c.id).then((r) => ({ r, c })),
    onSuccess: ({ r, c }) => {
      const shared = usesSharedBot(c);
      if (r.ok) setNotice(ta('testOk', { name: c.name }));
      else setNotice(shared ? ta('testSharedBot', { name: c.name }) : ta('testFailed', { name: c.name }));
      // the server's own sentence, as data; the shared-bot case is already said in our words
      setReason(!r.ok && !shared && r.error !== null ? ta('testReason', { reason: r.error.slice(0, REASON_MAX) }) : '');
    },
    onError: (e, c) => {
      setReason('');
      const p = readSaveProblem(e);
      setNotice(p.kind === 'forbidden' ? ta('testForbidden', { name: c.name }) : p.kind === 'other' ? ta('testRejected', { name: c.name }) : ta('testUnknown', { name: c.name }));
    },
  });

  const channels = list.data ?? [];
  let body;
  if (list.isPending) body = <p className="ob-note dz-text-muted" role="status" aria-busy="true">{t('notifyLoading')}</p>;
  else if (list.isError && isForbidden(list.error)) body = <Banner tone="problem" title={t('notifyForbidden')} />;
  else if (list.isError) {
    body = <Banner tone="problem" announce="assertive" title={t('notifyLoadFailed')} action={<Button variant="secondary" onClick={() => { void list.refetch(); }}>{t('notifyRetry')}</Button>} />;
  } else if (channels.length === 0) body = <p className="ob-note ob-bad">{t('notifyEmpty')}</p>;
  else {
    body = (
      <ul className="ob-channels" aria-label={t('notifyKicker')}>
        {channels.map((c) => (
          <li key={c.id} className="ob-channel">
            <span className="ob-channel-text">
              <span>{c.name}</span>
              {c.detail !== '' && <span className="ob-note dz-text-muted ob-mono">{c.detail}</span>}
              {canEdit && usesSharedBot(c) && <span className="ob-note dz-text-muted">{ta('testSharedBotHint')}</span>}
            </span>
            <Tag variant="neutral">{c.enabled ? t('notifyOn') : t('notifyOff')}</Tag>
            {canEdit && (
              <Button
                variant="ghost"
                icon={<PaperPlaneTilt size={16} />}
                disabled={!c.enabled}
                loading={test.isPending && test.variables?.id === c.id}
                aria-label={ta('testLabel', { name: c.name })}
                onClick={() => { setNotice(''); setReason(''); test.mutate(c); }}
              >
                {t('notifyTest')}
              </Button>
            )}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section className="ob-step ob-notify">
      <header className="ob-head">
        <h1 className="ob-h1" tabIndex={-1} ref={heading}>{t('notifyTitle')}</h1>
        <p className="ob-lead dz-text-muted">{t('notifyText')}</p>
      </header>
      <div className="ob-card">
        <span className="ob-kicker">{t('notifyKicker')}</span>
        {body}
        <div role="status" className="ob-note">
          {notice}
          {reason === '' ? null : <span className="dz-text-muted"> {reason}</span>}
        </div>
        <div role="status" className="ob-note">
          {routeText}
          {routeHint && <span className="dz-text-muted"> {t('notifyRouteHint')}</span>}
        </div>
        {routeRetry && route.variables !== undefined && (
          <div><Button variant="secondary" type="button" onClick={() => { if (route.variables !== undefined) route.mutate(route.variables); }}>{t('notifyRouteRetry')}</Button></div>
        )}
        {canEdit ? (
          <div><Button variant="secondary" type="button" icon={<Plus size={16} />} disabled={route.isPending} onClick={() => { setNotice(''); setReason(''); route.reset(); setAdding(true); }}>{t('notifyAdd')}</Button></div>
        ) : (
          <p className="ob-note dz-text-muted">{t('notifyReadOnly')}</p>
        )}
        <p className="ob-note dz-text-muted">{t('notifyRoutes')}</p>
      </div>
      <div className="ob-actions">
        <Button type="button" variant="ghost" className="ob-end" onClick={onFinish}>{t('later')}</Button>
        <Button type="button" variant="primary" onClick={onFinish}>{t('finish')}</Button>
      </div>
      {canEdit && adding && (
        <ChannelDialog
          source={source}
          mode={{ kind: 'create' }}
          onClose={() => { setAdding(false); }}
          onSaved={(c) => { setAdding(false); route.mutate({ id: c.id, name: c.name }); }}
        />
      )}
    </section>
  );
}
