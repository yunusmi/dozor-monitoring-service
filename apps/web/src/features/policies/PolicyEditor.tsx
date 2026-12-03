import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Tag } from '@dozor/ui/tag';
import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { Info } from '@phosphor-icons/react/dist/ssr/Info';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ApiError, isAbort, queryKey, useActionKey, useSession } from '../../app/public';
import { LevelCard } from './LevelCard';
import { SimulationPanel } from './SimulationPanel';
import { messages } from './messages';
import { DEFAULT_DELAY_MIN, MAX_LEVELS, draftOf, emptyDraft, isDirty, levelIndexOf, levelKey, problemsOf, writeOf, type Directory, type PolicyDraft, type PolicyRow } from './model';
import { issueText } from './present';
import type { PoliciesSource } from './source';

type ServerProblem = 'conflict' | 'forbidden' | 'unknown' | 'other';

/** What a failed write means. The code decides, never the message text. An unknown outcome is never called "not saved". */
export function readServerProblem(error: unknown): ServerProblem {
  if (error instanceof ApiError) {
    if (error.code === 'conflict') return 'conflict';
    if (error.status === 403 || error.code === 'forbidden') return 'forbidden';
    if (error.mayHaveBeenApplied || error.status >= 500 || error.status === 408) return 'unknown';
    return 'other';
  }
  return 'unknown';
}

export interface PolicyEditorProps {
  source: PoliciesSource;
  /** null = a new policy. */
  row: PolicyRow | null;
  canEdit: boolean;
  now: () => number;
  onBack: () => void;
}

function move<T>(list: readonly T[], from: number, to: number): T[] {
  const copy = [...list];
  const [item] = copy.splice(from, 1);
  if (item !== undefined) copy.splice(to, 0, item);
  return copy;
}

export function PolicyEditor({ source, row, canEdit, now, onBack }: PolicyEditorProps) {
  const t = messages.useT();
  const client = useQueryClient();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const action = useActionKey();
  const summaryRef = useRef<HTMLDivElement>(null);

  const [initial] = useState<PolicyDraft>(() => (row === null ? emptyDraft() : draftOf(row)));
  const [draft, setDraft] = useState<PolicyDraft>(initial);
  const [baseline, setBaseline] = useState<PolicyDraft>(initial);
  const [saved, setSaved] = useState<PolicyRow | null>(row);
  const [attempted, setAttempted] = useState(false);
  const [problem, setProblem] = useState<ServerProblem | null>(null);
  const [notice, setNotice] = useState('');
  const [leaving, setLeaving] = useState(false);

  const readOnly = !canEdit || (row !== null && !row.editable);
  const listKey = queryKey({ orgId, envId: null }, 'policies', 'list');
  const dirQuery = useQuery({
    queryKey: queryKey({ orgId, envId: null }, 'policies', 'directory'),
    queryFn: ({ signal }) => source.directory(signal),
    retry: (count, error) => !isAbort(error) && !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 1,
  });

  const mutation = useMutation({
    mutationFn: (sent: PolicyDraft) => (saved === null ? source.create(writeOf(sent), action.key()) : source.update(saved.id, writeOf(sent))),
    onSuccess: async (result, sent) => {
      action.settle();
      setSaved(result);
      setBaseline(sent);
      setAttempted(false);
      setNotice(t('saved', { name: result.name }));
      await client.invalidateQueries({ queryKey: listKey });
    },
    onError: async (error) => {
      action.settle(error);
      const next = readServerProblem(error);
      setProblem(next);
      // an unknown outcome: it may be saved already, so refresh the list instead of guessing
      if (next === 'unknown') await client.invalidateQueries({ queryKey: listKey });
    },
  });

  const dir: Directory | undefined = dirQuery.data;
  const problems = dir === undefined ? [] : problemsOf(draft, dir, saved?.id ?? 'new');
  const dirty = isDirty(draft, baseline);
  const showErrors = attempted;

  const patch = (next: Partial<PolicyDraft>): void => {
    setDraft((d) => ({ ...d, ...next }));
    setNotice('');
    setProblem(null);
  };

  const submit = (): void => {
    if (readOnly || dir === undefined || mutation.isPending) return;
    setNotice('');
    setProblem(null);
    if (problems.length > 0) {
      setAttempted(true);
      queueMicrotask(() => { summaryRef.current?.focus(); });
      return;
    }
    mutation.mutate(draft);
  };

  const back = (): void => {
    if (dirty && !readOnly) setLeaving(true);
    else onBack();
  };

  const codesAt = (path: string): string[] => problems.filter((p) => p.path === path).map((p) => p.code);
  const nameError = showErrors ? codesAt('name')[0] : undefined;
  const nameText = nameError !== undefined ? issueText(nameError, t) : problem === 'conflict' ? t('nameTaken') : undefined;
  const repeatError = showErrors ? codesAt('repeatTimes')[0] : undefined;
  const pauseError = showErrors ? codesAt('repeatPauseMin')[0] : undefined;
  const listError = showErrors ? (codesAt('levels')[0] ?? codesAt('version')[0]) : undefined;

  let body;
  if (dirQuery.isError) {
    body = (
      <Banner tone="problem" icon={<Warning size={20} />} title={t('dirErrorTitle')} announce="assertive" action={<Button variant="secondary" onClick={() => { void dirQuery.refetch(); }}>{t('retry')}</Button>}>
        {t('dirErrorText')}
      </Banner>
    );
  } else if (dir === undefined) {
    body = <p role="status" className="policies-quiet dz-text-muted">{t('dirLoading')}</p>;
  } else {
    body = (
      <>
        {showErrors && problems.length > 0 && (
          <div ref={summaryRef} tabIndex={-1} className="policies-summary">
            <Banner tone="problem" icon={<Warning size={20} />} title={t('summaryTitle', { count: problems.length })} announce="assertive" />
          </div>
        )}
        <ol className="policies-levels" aria-label={t('levelsLabel')}>
          {draft.levels.map((level, i) => {
            const own = showErrors ? problems.filter((p) => levelIndexOf(p.path) === i && !p.path.endsWith('.delayMin')).map((p) => p.code) : [];
            const delayBad = showErrors && problems.some((p) => p.path === `levels[${String(i)}].delayMin`);
            return (
              <li key={level.key}>
                <LevelCard
                  index={i}
                  count={draft.levels.length}
                  level={level}
                  directory={dir}
                  readOnly={readOnly}
                  levelErrors={[...new Set(own)]}
                  delayError={delayBad}
                  onChange={(next) => { patch({ levels: draft.levels.map((l, j) => (j === i ? next : l)) }); }}
                  onMove={(to) => { patch({ levels: move(draft.levels, i, to) }); }}
                  onRemove={() => { patch({ levels: draft.levels.filter((_, j) => j !== i) }); }}
                />
              </li>
            );
          })}
        </ol>
        {listError !== undefined && <p className="policies-errors">{issueText(listError, t)}</p>}
        {!readOnly && (
          <div className="policies-addlevel">
            <Button variant="secondary" icon={<Plus size={16} aria-hidden="true" />} disabled={draft.levels.length >= MAX_LEVELS} onClick={() => { patch({ levels: [...draft.levels, { key: levelKey(), delayMin: String(DEFAULT_DELAY_MIN), targets: [] }] }); }}>
              {t('addLevel')}
            </Button>
            {draft.levels.length >= MAX_LEVELS && <span className="policies-quiet dz-text-muted">{t('levelsLimit', { max: MAX_LEVELS })}</span>}
          </div>
        )}
        <fieldset className="policies-after" disabled={readOnly}>
          <legend>{t('afterLast')}</legend>
          <Field label={t('repeatLabel')} error={repeatError === undefined ? undefined : issueText(repeatError, t)}>
            {(c) => <Input {...c} className="policies-num-input" inputMode="numeric" value={draft.repeatTimes} onChange={(e) => { patch({ repeatTimes: e.target.value }); }} />}
          </Field>
          <Field label={t('pauseLabel')} hint={t('pauseHint')} error={pauseError === undefined ? undefined : issueText(pauseError, t)}>
            {(c) => <Input {...c} className="policies-num-input" inputMode="numeric" value={draft.repeatPauseMin} onChange={(e) => { patch({ repeatPauseMin: e.target.value }); }} />}
          </Field>
        </fieldset>
      </>
    );
  }

  const failure =
    problem === 'unknown' ? { title: t('maybeSavedTitle'), text: t('maybeSavedText') }
    : problem === 'forbidden' ? { title: t('saveFailedTitle'), text: t('forbiddenText') }
    : problem === 'other' ? { title: t('saveFailedTitle'), text: t('saveFailedText') }
    : null;

  return (
    <div className="policies-editor">
      <div className="policies-main">
        <div className="policies-crumb">
          <Button variant="ghost" icon={<ArrowLeft size={16} aria-hidden="true" />} onClick={back}>{t('back')}</Button>
        </div>
        <h1 className="dz-sr-only">{saved?.name ?? t('newName')}</h1>
        <div className="policies-namebar">
          <Field label={t('nameLabel')} className="policies-name" error={nameText}>
            {(c) => <Input {...c} className="policies-name-input" value={draft.name} readOnly={readOnly} onChange={(e) => { patch({ name: e.target.value }); }} />}
          </Field>
          {!readOnly && (
            <Button variant="primary" className="policies-save" loading={mutation.isPending} onClick={submit}>
              {mutation.isPending ? t('saving') : t('save')}
            </Button>
          )}
        </div>
        <p role="status" className="policies-notice dz-text-muted">{notice}</p>
        {!canEdit && <p className="policies-quiet dz-text-muted">{t('readOnlyNote')}</p>}
        {canEdit && row !== null && !row.editable && <p className="policies-quiet dz-text-muted">{t('unreadableNote')}</p>}
        {failure !== null && (
          <Banner tone="problem" icon={<Warning size={20} />} title={failure.title} announce="assertive">{failure.text}</Banner>
        )}
        {body}
      </div>
      <aside className="policies-aside" aria-label={t('title')}>
        <section className="policies-panel-block" aria-labelledby="policies-applies-title">
          <h2 id="policies-applies-title" className="policies-kicker">{t('appliesTitle')}</h2>
          {saved === null || saved.bindings.length === 0 ? (
            <p className="policies-quiet dz-text-muted">{t('appliesNone')}</p>
          ) : (
            <ul className="policies-bindings">
              {saved.bindings.map((b, i) => (
                <li key={`${b.serviceId ?? ''}-${b.checkKind ?? ''}-${b.severity ?? ''}-${String(i)}`}>
                  <span>{b.serviceId === null ? t('bindAnyService') : t('bindService')} · {b.checkKind ?? t('bindAnyKind')}</span>
                  <Tag variant="neutral">{b.severity === 'critical' ? t('sevCritical') : b.severity === 'warning' ? t('sevWarning') : t('sevAny')}</Tag>
                </li>
              ))}
            </ul>
          )}
        </section>
        {dir !== undefined && <SimulationPanel draft={draft} directory={dir} source={source} savedId={saved !== null && !dirty ? saved.id : null} now={now} />}
        <p className="policies-snapshot"><Info size={18} aria-hidden="true" /><span>{t('snapshotNote')}</span></p>
      </aside>
      {leaving && (
        <Dialog
          open
          role="alertdialog"
          onClose={() => { setLeaving(false); }}
          title={t('discardTitle')}
          actions={
            <>
              <Button variant="ghost" onClick={() => { setLeaving(false); }}>{t('discardKeep')}</Button>
              <Button variant="secondary" onClick={onBack}>{t('discardLeave')}</Button>
            </>
          }
        >
          <DialogText>{t('discardText')}</DialogText>
        </Dialog>
      )}
    </div>
  );
}
