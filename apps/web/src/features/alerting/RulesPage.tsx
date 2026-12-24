import { Banner } from '@dozor/ui/banner';
import { Card } from '@dozor/ui/card';
import { Input } from '@dozor/ui/input';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Button } from '@dozor/ui/button';
import { useEffect, useId, useMemo, useState } from 'react';
import { isAbort, queryKey, useLeaveGuard, useSession } from '../../app/public';
import type { RulesRecord } from './contract';
import { LeaveDialog, Loading, LoadError, PageHead, SaveBar, SaveFailure } from './parts';
import { readSaveProblem, useRights, type SaveProblem } from './problems';
import { messages } from './messages';
import {
  METRICS,
  buildRequest,
  canSave,
  checkDraft,
  draftFromRules,
  sameDraft,
  unknownKindCount,
  type FieldError,
  type MetricUnit,
  type RulesDraft,
  type ScalarField,
} from './rules';
import type { AlertingSource } from './source';
import { useAlertingSource } from './useSource';

type T = ReturnType<typeof messages.useT>;

function errorText(t: T, e: FieldError): string {
  switch (e.code) {
    case 'required': return t('errRequired');
    case 'notNumber': return t('errNotNumber');
    case 'notInteger': return t('errNotInteger');
    case 'outOfRange': return e.max === undefined ? t('errMin', { min: e.min ?? 0 }) : t('errRange', { min: e.min ?? 0, max: e.max });
    case 'notStricter': return t('errNotStricter');
    case 'criticalRequired': return t('errCriticalRequired');
    case 'flapOrder': return t('errFlapOrder');
  }
}

const UNIT: Record<MetricUnit, 'unitPercent' | 'unitDays' | 'unitCount' | 'unitMs'> = {
  percent: 'unitPercent',
  days: 'unitDays',
  count: 'unitCount',
  ms: 'unitMs',
};

const SCALAR_LABEL: Record<ScalarField, 'lFlapN' | 'lFlapM' | 'lMinLocations' | 'lCooldownWarning' | 'lCooldownCritical' | 'lOrphan' | 'lMaxOpen'> = {
  flapN: 'lFlapN',
  flapM: 'lFlapM',
  minLocations: 'lMinLocations',
  cooldownWarning: 'lCooldownWarning',
  cooldownCritical: 'lCooldownCritical',
  orphanDays: 'lOrphan',
  maxOpenDays: 'lMaxOpen',
};
const SCALAR_HINT: Record<ScalarField, 'hFlapN' | 'hFlapM' | 'hMinLocations' | 'hCooldownWarning' | 'hCooldownCritical' | 'hOrphan' | 'hMaxOpen'> = {
  flapN: 'hFlapN',
  flapM: 'hFlapM',
  minLocations: 'hMinLocations',
  cooldownWarning: 'hCooldownWarning',
  cooldownCritical: 'hCooldownCritical',
  orphanDays: 'hOrphan',
  maxOpenDays: 'hMaxOpen',
};

function Cell({ label, value, error, disabled, onChange, placeholder }: { label: string; value: string; error: string | null; disabled: boolean; onChange: (v: string) => void; placeholder?: string | undefined }) {
  const errId = useId();
  return (
    <div className="al-cell">
      <Input
        aria-label={label}
        value={value}
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        invalid={error !== null}
        aria-describedby={error === null ? undefined : errId}
        placeholder={placeholder}
        onChange={(e) => { onChange(e.target.value); }}
      />
      {error !== null && (
        <span id={errId} className="al-err"><WarningCircle size={14} aria-hidden="true" />{error}</span>
      )}
    </div>
  );
}

/** G2. `source` is the explicit parameter of the API: tests and previews bring a fake, the app brings the HTTP one. */
export function RulesView({ source }: { source: AlertingSource }) {
  const t = messages.useT();
  const rights = useRights('engineer');
  const { company, environment } = useSession();
  const limited = company?.unrestrictedScope !== true;
  const selected = limited ? environment ?? company?.environments[0] : undefined;
  const client = useQueryClient();
  const navigate = useNavigate();
  const scope = useMemo(() => ({ orgId: company?.id ?? '', envId: null }), [company?.id]);
  const key = limited ? queryKey(scope, 'alert-rules', company?.environments.map((e) => e.id)) : queryKey(scope, 'alert-rules');
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => source.getRules(signal), retry: (n, e) => !isAbort(e) && n < 1 });
  const saved: RulesRecord | undefined = query.data;
  const baseline = useMemo(() => {
    if (saved === undefined) return null;
    const override = selected === undefined ? undefined : saved.overrides.find((o) => o.env_id === selected.id);
    return draftFromRules(saved.defaults, override?.rules);
  }, [saved, selected]);
  const [edit, setEdit] = useState<RulesDraft | null>(null);
  const [problem, setProblem] = useState<SaveProblem | null>(null);
  const [notice, setNotice] = useState('');
  const draft = rights.canEdit ? edit ?? baseline : baseline;
  const dirty = edit !== null && baseline !== null && !sameDraft(edit, baseline);
  const errors = useMemo(() => (draft === null || baseline === null ? null : checkDraft(draft, baseline)), [draft, baseline]);
  const saveable = saved !== undefined && draft !== null && errors !== null && canSave(saved, draft, errors);
  const blocker = useLeaveGuard(dirty);

  const mutation = useMutation({
    mutationFn: (body: ReturnType<typeof buildRequest>) => source.putRules(body),
    onSuccess: async (next) => {
      // T-462: a read still under way (the re-read after an unknown outcome is not awaited, so a retry can succeed before it answers)
      // started before this save: cancelled first, or its older answer would land on top of the saved rules. setQueryData does not.
      await client.cancelQueries({ queryKey: key });
      client.setQueryData(key, next);
      setEdit(null);
      setProblem(null);
      setNotice(t('saved'));
    },
    onError: (error) => {
      const next = readSaveProblem(error);
      setProblem(next);
      // an unknown outcome: it may be saved already, so read it again; the user's edits stay where they are (the draft is its own state,
      // a late read only moves the baseline under it). Not awaited (T-462): an awaited onError keeps the mutation pending, so the fields
      // and the save bar would stay locked for the whole re-read.
      if (next.kind === 'unknown') void client.invalidateQueries({ queryKey: key });
    },
  });

  // a clean form must not keep a stale "saved" notice once the user edits again
  useEffect(() => { if (dirty) setNotice(''); }, [dirty]);

  if (query.isPending) return <div className="al-page"><PageHead title={t('rulesTitle')} lead={t('rulesLead')} /><Loading /></div>;
  if (query.isError || saved === undefined || draft === null || baseline === null || errors === null) {
    return <div className="al-page"><PageHead title={t('rulesTitle')} lead={t('rulesLead')} /><LoadError onRetry={() => { void query.refetch(); }} /></div>;
  }

  const set = (patch: Partial<RulesDraft>): void => { setEdit({ ...draft, ...patch }); setProblem(null); };
  const setThreshold = (metric: (typeof METRICS)[number]['metric'], part: 'warning' | 'critical', value: string): void => {
    set({ thresholds: { ...draft.thresholds, [metric]: { ...draft.thresholds[metric], [part]: value } } });
  };
  const disabled = !rights.canEdit || mutation.isPending;
  const reason = errors.count > 0 ? t('blockedInvalid', { count: errors.count }) : !saveable ? t('blockedContract') : null;
  const overrides = saved.overrides.length;
  const unknownKinds = unknownKindCount(saved);

  const scalarRow = (f: ScalarField) => (
    <div className="al-row" key={f}>
      <span className="al-row-text"><span className="al-row-name">{t(SCALAR_LABEL[f])}</span><span className="al-row-hint">{t(SCALAR_HINT[f])}</span></span>
      <Cell label={t(SCALAR_LABEL[f])} value={draft[f]} disabled={disabled} placeholder={f === 'maxOpenDays' ? t('never') : undefined} error={errors.scalars[f] === undefined ? null : errorText(t, errors.scalars[f])} onChange={(v) => { set({ [f]: v }); }} />
    </div>
  );

  return (
    <div className="al-page">
      <PageHead title={t('rulesTitle')} lead={selected === undefined ? t('rulesLead') : t('rulesEnvironment', { name: selected.name })}>
        {rights.canEdit && <SaveBar dirty={dirty} blockedReason={reason} saving={mutation.isPending} reasonId="al-rules-reason" onDiscard={() => { setEdit(null); setProblem(null); }} onSave={() => { mutation.mutate(buildRequest(saved, draft)); }} />}
      </PageHead>
      <div role="status" className="al-notice">{notice}</div>
      {!rights.canEdit && <p className="al-quiet">{t('rulesReadOnly')}</p>}
      {problem !== null && <SaveFailure problem={problem} />}

      <Card kicker={t('kThresholds')} className="al-card">
        <div className="al-grid al-grid-head" aria-hidden="true"><span>{t('colMetric')}</span><span>{t('colWarning')}</span><span>{t('colCritical')}</span></div>
        <div className="al-table" role="group" aria-label={t('kThresholds')}>
          {METRICS.map(({ metric, unit }) => {
            const row = draft.thresholds[metric];
            const e = errors.thresholds[metric];
            const name = t(`m_${metric}`);
            return (
              <div className="al-grid al-row" key={metric}>
                <span className="al-row-text"><span className="al-row-name">{name}</span><span className="al-row-hint">{t(`h_${metric}`)} · {t(UNIT[unit])}</span></span>
                <Cell label={`${name}: ${t('colWarning')}`} value={row.warning} disabled={disabled} error={e?.warning === undefined ? null : errorText(t, e.warning)} onChange={(v) => { setThreshold(metric, 'warning', v); }} />
                <Cell label={`${name}: ${t('colCritical')}`} value={row.critical} disabled={disabled} placeholder={metric === 'cpu' ? t('none') : undefined} error={e?.critical === undefined ? null : errorText(t, e.critical)} onChange={(v) => { setThreshold(metric, 'critical', v); }} />
              </div>
            );
          })}
        </div>
      </Card>

      <div className="al-two">
        <Card kicker={t('kNoise')} className="al-card">
          {(['flapN', 'flapM', 'minLocations', 'cooldownWarning', 'cooldownCritical'] as const).map(scalarRow)}
        </Card>
        <Card kicker={t('kLifecycle')} className="al-card">
          {(['orphanDays', 'maxOpenDays'] as const).map(scalarRow)}
          <p className="al-quiet">{t('lifecycleNote')}</p>
        </Card>
      </div>

      {unknownKinds > 0 && <Banner tone="notice" title={t('unknownKinds', { count: unknownKinds })}>{t('unknownKindsText')}</Banner>}
      {!limited && <Banner tone="notice" title={overrides === 0 ? t('overridesNone') : t('overridesSome', { count: overrides })}>
          <Button variant="ghost" onClick={() => { void navigate({ to: '/settings/environments' }); }}>{t('toEnvironments')}</Button>
      </Banner>}
      <LeaveDialog blocker={blocker} />
    </div>
  );
}

export default function RulesPage() {
  const source = useAlertingSource();
  return source === null ? null : <RulesView source={source} />;
}
