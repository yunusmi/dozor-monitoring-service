import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { Input } from '@dozor/ui/input';
import { Toggle } from '@dozor/ui/toggle';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useId, useMemo, useState } from 'react';
import { ApiError, isAbort, queryKey, useLeaveGuard, useSession } from '../../app/public';
import { messages } from './messages';
import { LeaveDialog, Loading, LoadError, PageHead, SaveBar, SaveFailure } from './parts';
import { readSaveProblem, useRights, type SaveProblem } from './problems';
import { parseInteger } from './rules';
import type { AlertingSource, IntegrationsRecord } from './source';
import { useAlertingSource } from './useSource';

/** ASSUMPTION (no contract): the history of alerts is kept 1..3650 days. */
const HISTORY_MIN = 1;
const HISTORY_MAX = 3650;

/** The curl example of the mockup: text only, a placeholder instead of a token (a real token is shown once, on creation). */
const DEPLOY_SNIPPET = [
  'curl -X POST "$DOZOR_URL/api/v1/deploys" \\',
  '  -H "Authorization: Bearer $DOZOR_CI_TOKEN" \\',
  '  -H "Idempotency-Key: $(uuidgen)" \\',
  '  -H "Content-Type: application/json" \\',
  '  -d \'{"service":"gateway","env":"production","version":"1.4.2","deployed_by":"ci"}\'',
].join('\n');

interface Draft {
  readonly enabled: Readonly<Record<string, boolean>>;
  readonly history: string;
}

const toDraft = (r: IntegrationsRecord): Draft => ({ enabled: Object.fromEntries(r.items.map((i) => [i.id, i.enabled])), history: String(r.alertHistoryDays) });
const same = (a: Draft, b: Draft): boolean =>
  a.history.trim() === b.history.trim() && Object.keys(a.enabled).length === Object.keys(b.enabled).length && Object.entries(a.enabled).every(([k, v]) => b.enabled[k] === v);

const KNOWN = ['prometheus', 'grafana', 'opentelemetry', 'github'] as const;
type Known = (typeof KNOWN)[number];
const isKnown = (id: string): id is Known => (KNOWN as readonly string[]).includes(id);

/** `/integrations` is in the contract but not served yet (Q-122): the API answers 404. Not a failure to retry, a part that is not there. */
const isUnserved = (e: unknown): boolean => e instanceof ApiError && e.status === 404;

/** G4 (the part that is not environments: those are features/environments, linked below). */
export function IntegrationsView({ source }: { source: AlertingSource }) {
  const t = messages.useT();
  const rights = useRights('admin');
  const { company } = useSession();
  const client = useQueryClient();
  const navigate = useNavigate();
  const scope = useMemo(() => ({ orgId: company?.id ?? '', envId: null }), [company?.id]);
  const key = queryKey(scope, 'integrations');
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => source.getIntegrations(signal), retry: (n, e) => !isAbort(e) && !isUnserved(e) && n < 1 });
  const [edit, setEdit] = useState<Draft | null>(null);
  const [problem, setProblem] = useState<SaveProblem | null>(null);
  const [notice, setNotice] = useState('');
  const baseline = useMemo(() => (query.data === undefined ? null : toDraft(query.data)), [query.data]);
  const draft = edit ?? baseline;
  const dirty = edit !== null && baseline !== null && !same(edit, baseline);
  const blocker = useLeaveGuard(dirty);
  const historyId = useId();

  const save = useMutation({
    mutationFn: (value: IntegrationsRecord) => source.putIntegrations(value),
    onSuccess: (next) => { client.setQueryData(key, next); setEdit(null); setProblem(null); setNotice(t('saved')); },
    onError: async (error) => {
      const next = readSaveProblem(error);
      setProblem(next);
      if (next.kind === 'unknown') await client.invalidateQueries({ queryKey: key });
    },
  });

  const days = draft === null ? null : parseInteger(draft.history);
  const historyBad = draft !== null && (days === null || days < HISTORY_MIN || days > HISTORY_MAX);
  const disabled = !rights.canEdit || save.isPending;

  const body = ((): React.ReactNode => {
    if (query.isPending) return <Loading />;
    if (query.isError && isUnserved(query.error)) return <p className="al-quiet">{t('intUnavailable')}</p>;
    if (query.isError || query.data === undefined || draft === null) return <LoadError onRetry={() => { void query.refetch(); }} />;
    const data = query.data;
    const set = (patch: Partial<Draft>): void => { setEdit({ ...draft, ...patch }); setProblem(null); setNotice(''); };
    return (
      <>
        <ul className="al-list" aria-label={t('kIntegrations')}>
          {data.items.map((i) => (
            <li key={i.id} className="al-list-row">
              <span className="al-row-text">
                <span className="al-row-name">{isKnown(i.id) ? t(`int_${i.id}`) : i.id}</span>
                {isKnown(i.id) && <span className="al-row-hint">{t(`intHint_${i.id}`)}</span>}
              </span>
              <Toggle checked={draft.enabled[i.id] ?? false} disabled={disabled} label={isKnown(i.id) ? t('intToggle', { name: t(`int_${i.id}`) }) : i.id} onChange={(v) => { set({ enabled: { ...draft.enabled, [i.id]: v } }); }} />
            </li>
          ))}
        </ul>
        <div className="al-field">
          <label htmlFor={historyId}>{t('historyLabel')}</label>
          <Input id={historyId} value={draft.history} disabled={disabled} invalid={historyBad} inputMode="numeric" autoComplete="off" aria-describedby={historyBad ? `${historyId}-e` : undefined} onChange={(e) => { set({ history: e.target.value }); }} />
          {historyBad && <span id={`${historyId}-e`} className="al-err"><WarningCircle size={14} aria-hidden="true" />{t('errRange', { min: HISTORY_MIN, max: HISTORY_MAX })}</span>}
        </div>
      </>
    );
  })();

  return (
    <div className="al-page">
      <PageHead title={t('intTitle')} lead={t('intLead')}>
        {rights.canEdit && query.isSuccess && draft !== null && (
          <SaveBar
            dirty={dirty}
            blockedReason={historyBad ? t('blockedHistory') : null}
            saving={save.isPending}
            reasonId={`${historyId}-reason`}
            onDiscard={() => { setEdit(null); setProblem(null); }}
            onSave={() => { if (days !== null) save.mutate({ items: Object.entries(draft.enabled).map(([id, enabled]) => ({ id, enabled })), alertHistoryDays: days }); }}
          />
        )}
      </PageHead>
      {!rights.canEdit && <p className="al-quiet">{t('readOnlyNote')}</p>}
      {problem !== null && <SaveFailure problem={problem} />}
      <div role="status" className="al-notice">{notice}</div>

      <Card kicker={t('kEnvironments')} className="al-card">
        <p className="al-quiet">{t('envText')}</p>
        <div><Button variant="secondary" onClick={() => { void navigate({ to: '/settings/environments' }); }}>{t('toEnvironments')}</Button></div>
      </Card>

      <Card kicker={t('kDeploys')} className="al-card">
        <p className="al-quiet">{t('deployText')}</p>
        <pre className="al-code" tabIndex={0} aria-label={t('deployCodeLabel')}>{DEPLOY_SNIPPET}</pre>
        <p className="al-quiet">{t('deployNote')}</p>
      </Card>

      <Card kicker={t('kIntegrations')} className="al-card">{body}</Card>
      <LeaveDialog blocker={blocker} />
    </div>
  );
}

export default function IntegrationsPage() {
  const source = useAlertingSource();
  return source === null ? null : <IntegrationsView source={source} />;
}
