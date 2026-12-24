import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { Info } from '@phosphor-icons/react/dist/ssr/Info';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ApiError, isAbort, queryKey, useActionKey, useLeaveGuard, useSession } from '../../app/public';
import { LevelCard } from './LevelCard';
import { SimulationPanel } from './SimulationPanel';
import { messages } from './messages';
import { BindingsCard } from './BindingsCard';
import { DEFAULT_DELAY_MIN, MAX_LEVELS, bindingIndexOf, bindingProblemsOf, draftOf, emptyDraft, isDirty, levelIndexOf, levelKey, problemsOf, writeOf, type Directory, type PolicyDraft, type PolicyRow } from './model';
import { issueText } from './present';
import type { PoliciesSource } from './source';

type ServerProblem = 'conflict' | 'forbidden' | 'unknown' | 'binding' | 'other';

/**
 * The binding the server refused (`validation_failed` with the field `body.bindings[i]` or `body.bindings[i].service_id`: the same one
 * twice, or a service it does not know). `n` is 1-based; null when the error is about something else.
 */
export function refusedBinding(error: unknown): { readonly n: number; readonly service: boolean } | null {
  if (!(error instanceof ApiError) || error.code !== 'validation_failed' || error.field === undefined) return null;
  const m = /(?:^|\.)bindings\[(\d{1,3})\](\.service_id)?/.exec(error.field);
  if (m?.[1] === undefined) return null;
  return { n: Number(m[1]) + 1, service: m[2] !== undefined };
}

/** What a failed write means. The code decides, never the message text. An unknown outcome is never called "not saved". */
export function readServerProblem(error: unknown): ServerProblem {
  // the outcome first: while the key is not settled (no answer, 5xx, 408, an unreadable 2xx, idempotency_in_progress, mayHaveBeenApplied)
  // the first request may still create the policy, whatever the code says. Same condition as keyIsSettled and features/incidents.
  if (!(error instanceof ApiError)) return 'unknown';
  if (error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'invalid_response' || error.code === 'idempotency_in_progress') return 'unknown';
  if (error.code === 'conflict') return 'conflict';
  if (error.status === 403 || error.code === 'forbidden') return 'forbidden';
  if (refusedBinding(error) !== null) return 'binding';
  return 'other';
}

export interface PolicyEditorProps {
  source: PoliciesSource;
  /** null = a new policy. */
  row: PolicyRow | null;
  canEdit: boolean;
  /** The member may read the company's people, schedules and channels (unrestricted scope). Without it: no lists, placeholders, no simulation. */
  companyData: boolean;
  now: () => number;
  onBack: () => void;
}

const NO_DIRECTORY: Directory = { people: [], schedules: [], channels: [], services: [] };

function move<T>(list: readonly T[], from: number, to: number): T[] {
  const copy = [...list];
  const [item] = copy.splice(from, 1);
  if (item !== undefined) copy.splice(to, 0, item);
  return copy;
}

export function PolicyEditor({ source, row, canEdit, companyData, now, onBack }: PolicyEditorProps) {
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
  const [refused, setRefused] = useState<{ readonly n: number; readonly service: boolean } | null>(null);
  const [bindingNote, setBindingNote] = useState('');
  const [notice, setNotice] = useState('');
  const [backAsk, setBackAsk] = useState(false);
  const [moveNote, setMoveNote] = useState('');
  const pendingFocus = useRef<{ key: string; dir: 'up' | 'down' } | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const stayRef = useRef<HTMLButtonElement>(null);

  // The draft is built once, from what the server showed at open. A member limited to some environments got only the bindings of the
  // services they see: if their rights widen while the editor is open, that partial draft must never be written back (the PATCH replaces
  // the whole list and would delete the hidden bindings). So the right to edit is frozen at open; reopening reads the full policy.
  const [fullView] = useState(() => canEdit && companyData);
  const rightsWidened = !fullView && canEdit && companyData;
  const readOnly = !canEdit || !fullView || (row !== null && !row.editable);
  const listKey = queryKey({ orgId, envId: null }, 'policies', 'list');
  const dirQuery = useQuery({
    queryKey: queryKey({ orgId, envId: null }, 'policies', 'directory'),
    queryFn: ({ signal }) => source.directory(signal),
    enabled: companyData,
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
    onError: (error) => {
      action.settle(error);
      const next = readServerProblem(error);
      setProblem(next);
      setRefused(next === 'binding' ? refusedBinding(error) : null);
      // an unknown outcome: it may be saved already, so refresh the list instead of guessing (the draft is the editor's own state, the
      // list read does not touch it). Not awaited (T-462): an awaited onError keeps the mutation pending, so the save would stay busy
      // («Сохраняем…») and refuse a retry for the whole re-read.
      if (next === 'unknown') void client.invalidateQueries({ queryKey: listKey });
    },
  });

  const dir: Directory | undefined = companyData ? dirQuery.data : NO_DIRECTORY;
  // the policy's own problems (they also stop the simulation) and those of where it applies (they only stop a save)
  const policyProblems = dir === undefined ? [] : problemsOf(draft, dir, saved?.id ?? 'new');
  const bindingProblems = dir === undefined ? [] : bindingProblemsOf(draft, dir);
  const problems = [...policyProblems, ...bindingProblems];
  const dirty = isDirty(draft, baseline) && !readOnly;
  // a link, Ctrl+K, browser back, a reload or closing the tab: asked too, not only our own Back button
  const blocker = useLeaveGuard(dirty);
  const asking = blocker.status === 'blocked' || backAsk;
  const stay = (): void => { setBackAsk(false); if (blocker.status === 'blocked') blocker.reset(); };
  const leave = (): void => { if (blocker.status === 'blocked') blocker.proceed(); else onBack(); };

  useEffect(() => { headingRef.current?.focus(); }, []);
  // after a move the person is still on the arrow they pressed (or the other one when it is now off)
  useEffect(() => {
    const p = pendingFocus.current;
    if (p === null) return;
    pendingFocus.current = null;
    const card = [...document.querySelectorAll<HTMLElement>('[data-level-key]')].find((el) => el.dataset['levelKey'] === p.key);
    const arrows = [...(card?.querySelectorAll<HTMLButtonElement>('[data-move]') ?? [])];
    const same = arrows.find((b) => b.dataset['move'] === p.dir && !b.disabled);
    (same ?? arrows.find((b) => !b.disabled))?.focus();
  }, [draft]);
  const showErrors = attempted;

  const patch = (next: Partial<PolicyDraft>): void => {
    setDraft((d) => ({ ...d, ...next }));
    setNotice('');
    setProblem(null);
  };

  const submit = (): void => {
    if (readOnly || mutation.isPending) return;
    if (dir === undefined) {
      setNotice(t('saveWaiting'));
      return;
    }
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
    if (dirty) setBackAsk(true);
    else onBack();
  };

  const codesAt = (path: string): string[] => problems.filter((p) => p.path === path).map((p) => p.code);
  const nameError = showErrors ? codesAt('name')[0] : undefined;
  const nameText = nameError !== undefined ? issueText(nameError, t) : problem === 'conflict' ? t('nameTaken') : undefined;
  const repeatError = showErrors ? codesAt('repeatTimes')[0] : undefined;
  const pauseError = showErrors ? codesAt('repeatPauseMin')[0] : undefined;
  const listError = showErrors ? (codesAt('levels')[0] ?? codesAt('version')[0]) : undefined;
  const bindingErrors = new Map<number, string[]>();
  if (showErrors) {
    for (const p of bindingProblems) {
      const i = bindingIndexOf(p.path);
      if (i === null) continue;
      const own = bindingErrors.get(i) ?? [];
      if (!own.includes(p.code)) own.push(p.code);
      bindingErrors.set(i, own);
    }
  }
  const bindingListErrors = showErrors ? [...new Set(codesAt('bindings'))] : [];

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
                  opaque={!companyData}
                  levelErrors={[...new Set(own)]}
                  delayError={delayBad}
                  onChange={(next) => { patch({ levels: draft.levels.map((l, j) => (j === i ? next : l)) }); }}
                  onMove={(to) => {
                    pendingFocus.current = { key: level.key, dir: to < i ? 'up' : 'down' };
                    patch({ levels: move(draft.levels, i, to) });
                    setMoveNote(t('moved', { from: i + 1, to: to + 1 }));
                  }}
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
    : problem === 'binding' ? { title: t('saveFailedTitle'), text: refused === null ? t('saveFailedText') : t(refused.service ? 'serverBindingService' : 'serverBinding', { n: refused.n }) }
    : problem === 'other' ? { title: t('saveFailedTitle'), text: t('saveFailedText') }
    : null;

  return (
    <div className="policies-editor">
      <div className="policies-main">
        <div className="policies-crumb">
          <Button variant="ghost" icon={<ArrowLeft size={16} aria-hidden="true" />} onClick={back}>{t('back')}</Button>
        </div>
        <h1 ref={headingRef} tabIndex={-1} className="dz-sr-only">{saved?.name ?? t('newName')}</h1>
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
        <p role="status" className="dz-sr-only">{moveNote}</p>
        {!canEdit && <p className="policies-quiet dz-text-muted">{t('readOnlyNote')}</p>}
        {!companyData && <p className="policies-quiet dz-text-muted">{t('limitedNote')}</p>}
        {rightsWidened && <p className="policies-quiet dz-text-muted">{t('reopenNote')}</p>}
        {canEdit && row !== null && !row.editable && <p className="policies-quiet dz-text-muted">{t('unreadableNote')}</p>}
        {failure !== null && (
          <Banner tone="problem" icon={<Warning size={20} />} title={failure.title} announce="assertive">{failure.text}</Banner>
        )}
        {body}
      </div>
      <aside className="policies-aside" aria-label={t('title')}>
        <BindingsCard
          bindings={draft.bindings}
          appliesNowhere={draft.appliesNowhere}
          // names only for a member who may read the company's services, and only once they are loaded
          directory={companyData ? (dir ?? null) : null}
          // nothing to pick from until the lists are loaded: the rules are shown, not edited, meanwhile
          readOnly={readOnly || dir === undefined}
          bindingErrors={bindingErrors}
          listErrors={bindingListErrors}
          onChange={(next) => { patch({ bindings: next.bindings, appliesNowhere: next.appliesNowhere }); }}
          onAnnounce={setBindingNote}
        />
        <p role="status" className="dz-sr-only">{bindingNote}</p>
        {companyData && dir !== undefined && (
          <SimulationPanel
            draft={draft}
            directory={dir}
            source={source}
            savedId={saved !== null && !dirty ? saved.id : null}
            now={now}
            onShowErrors={() => { setAttempted(true); queueMicrotask(() => { summaryRef.current?.focus(); }); }}
          />
        )}
        <p className="policies-snapshot"><Info size={18} aria-hidden="true" /><span>{t('snapshotNote')}</span></p>
      </aside>
      <Dialog
        open={asking}
        role="alertdialog"
        onClose={stay}
        title={t('discardTitle')}
        initialFocus={stayRef}
        actions={
          <>
            <Button ref={stayRef} variant="secondary" onClick={stay}>{t('discardKeep')}</Button>
            <Button variant="ghost" onClick={leave}>{t('discardLeave')}</Button>
          </>
        }
      >
        <DialogText>{t('discardText')}</DialogText>
      </Dialog>
    </div>
  );
}
