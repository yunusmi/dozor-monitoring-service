import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { DownloadSimple } from '@phosphor-icons/react/dist/ssr/DownloadSimple';
import { Copy } from '@phosphor-icons/react/dist/ssr/Copy';
import { FileText } from '@phosphor-icons/react/dist/ssr/FileText';
import { Sparkle } from '@phosphor-icons/react/dist/ssr/Sparkle';
import { Link, useParams } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorScreen, isAbort, isApiError, queryKey, useActionKey, useFormat, useSession } from '../../app/public';
import { Confirm } from './Confirm';
import { clean, clearBlockCache, exportFileName, toMarkdown } from './markdown';
import { messages } from './messages';
import { durationText, minutesBetween, mttaText, SECTION_LABEL, statusKey, UUID, type MessageKey } from './present';
import { isEditable, knownStatus, mayManage, transitions, type KnownStatus } from './rules';
import { SectionsEdit, SectionsView, StatusTag, TasksEdit, TasksView, type TaskDraft } from './Sections';
import { EMPTY_SECTIONS, SECTION_KEYS, type Person, type PostmortemInput, type PostmortemRecord, type PostmortemSource, type SectionKey, type Sections } from './source';
import { Timeline } from './Timeline';
import { usePostmortemSource } from './useSource';
import './postmortem.css';

type DialogKind = 'publish' | 'ai' | 'discard' | null;
interface Edit {
  readonly sections: Sections;
  readonly tasks: readonly TaskDraft[];
  /** The text came from the AI draft and was not edited yet (a hint on the screen only). */
  readonly ai: boolean;
  /** The state the editor started from, to tell "changed" from "opened". */
  readonly base: string;
}

const fingerprint = (sections: Sections, tasks: readonly { title: string; ownerId: string | null; done: boolean }[]): string =>
  JSON.stringify([SECTION_KEYS.map((k) => sections[k]), tasks.map((x) => [x.title, x.ownerId, x.done])]);

/** What to say about a failed call. Never `error.message`: a proxy may echo the request. */
function failureKey(error: unknown, fallback: MessageKey): { key: MessageKey; stale: boolean } {
  if (isApiError(error)) {
    // an unknown outcome comes first: `idempotency_in_progress` is a 409 too, but it means "the first attempt may still be running"
    if (error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'invalid_response' || error.code === 'idempotency_in_progress') return { key: 'failMaybe', stale: true };
    if (error.status === 403 || error.code === 'forbidden') return { key: 'failForbidden', stale: false };
    if (error.status === 409 || error.code === 'conflict') return { key: 'failConflict', stale: true };
    if (error.code === 'validation_failed') return { key: 'failValidation', stale: false };
  } else if (typeof error === 'object' && error !== null && (('mayHaveBeenApplied' in error && error.mayHaveBeenApplied === true) || ('name' in error && error.name === 'TimeoutError'))) {
    return { key: 'failMaybe', stale: true };
  }
  return { key: fallback, stale: false };
}

const notFoundLike = (e: unknown): boolean => isApiError(e) && (e.status === 404 || e.code === 'not_found');
const forbiddenLike = (e: unknown): boolean => isApiError(e) && (e.status === 403 || e.code === 'forbidden');
const retryOnce = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => { URL.revokeObjectURL(url); }, 1000);
}

/** The screen N3. `source` is the explicit parameter of the API (tests and demo bring a fake). */
export function PostmortemView({ source, incidentId }: { source: PostmortemSource; incidentId: string }) {
  const t = messages.useT();
  const format = useFormat();
  const client = useQueryClient();
  const { company, snapshot } = useSession();
  const userId = snapshot.user.id;
  const orgId = company?.id ?? '';
  const valid = UUID.test(incidentId);
  const ctxKey = queryKey({ orgId, envId: null }, 'incidents', 'postmortem-context', incidentId);
  const pmKey = queryKey({ orgId, envId: null }, 'postmortem', 'one', incidentId);

  const ctxQ = useQuery({ queryKey: ctxKey, queryFn: ({ signal }) => source.context(incidentId, signal), enabled: valid, retry: retryOnce });
  const pmQ = useQuery({ queryKey: pmKey, queryFn: ({ signal }) => source.get(incidentId, signal), enabled: valid, retry: retryOnce });
  const peopleQ = useQuery({ queryKey: queryKey({ orgId, envId: null }, 'postmortem', 'people'), queryFn: ({ signal }) => source.people(signal), enabled: valid, retry: false, staleTime: 5 * 60_000 });

  const people: readonly Person[] = useMemo(() => peopleQ.data ?? [], [peopleQ.data]);
  const ownerName = useCallback((id: string | null): string => {
    if (id === null) return t('ownerNone');
    if (id === userId) return t('ownerMe');
    return people.find((p) => p.id === id)?.name ?? t('ownerMember');
  }, [people, t, userId]);

  const ctx = ctxQ.data;
  const pm = pmQ.data ?? null;
  const envInScope = ctx !== undefined && (company?.environments ?? []).some((e) => e.id === ctx.envId);
  const manage = mayManage(company?.role, { unrestrictedScope: company?.unrestrictedScope, envInScope });
  const status = pm?.status ?? 'draft';

  const [edit, setEdit] = useState<Edit | null>(null);
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const [notice, setNotice] = useState('');
  const [showErrors, setShowErrors] = useState(false);
  const [focusHeading, setFocusHeading] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const mounted = useRef(true);
  const keys = useRef(0);
  const nextKey = useCallback(() => (keys.current += 1), []);
  const aiAction = useActionKey();

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // the memo of parsed texts belongs to one company: drop it when the company changes (a switch or a reset of the session) or the page closes
  useEffect(() => clearBlockCache, [orgId]);
  useEffect(() => {
    if (focusHeading > 0) heading.current?.focus();
  }, [focusHeading]);

  const openDialog = (kind: Exclude<DialogKind, null>): void => { setFailure(null); setDialog(kind); };

  const refresh = (): void => { void client.invalidateQueries({ queryKey: pmKey }); void client.invalidateQueries({ queryKey: ctxKey }); };

  /** One user action at a time; an unknown outcome refreshes the data and keeps the form. */
  const run = async <R,>(call: () => Promise<R>, fallback: MessageKey, onOk: (value: R) => void, onFail?: (error: unknown) => MessageKey | null): Promise<void> => {
    if (busy) return;
    setFailure(null);
    setBusy(true);
    try {
      const value = await call();
      if (mounted.current) onOk(value);
    } catch (error) {
      if (isAbort(error)) return;
      const { key, stale } = failureKey(error, fallback);
      if (stale) refresh();
      if (mounted.current) setFailure(onFail?.(error) ?? key);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const startEdit = (record: PostmortemRecord | null, ai = false): void => {
    const sections = record?.sections ?? EMPTY_SECTIONS;
    const tasks = (record?.tasks ?? []).map((x) => ({ key: nextKey(), title: x.title, ownerId: x.ownerId, done: x.done }));
    setShowErrors(false);
    setEdit({ sections, tasks, ai, base: fingerprint(sections, tasks) });
  };
  const dirty = edit !== null && fingerprint(edit.sections, edit.tasks) !== edit.base;

  const changeSection = (key: SectionKey, value: string): void => { setEdit((e) => (e === null ? e : { ...e, ai: false, sections: { ...e.sections, [key]: value } })); };
  const changeTasks = (tasks: readonly TaskDraft[]): void => { setEdit((e) => (e === null ? e : { ...e, ai: false, tasks })); };

  const send = (input: PostmortemInput, done: string): void => {
    void run(() => source.save(incidentId, input), 'failSave', (saved) => {
      client.setQueryData(pmKey, saved);
      setEdit(null);
      setDialog(null);
      setNotice(done);
      setFocusHeading((n) => n + 1);
    });
  };

  const cleanInput = (next: KnownStatus, sections: Sections, tasks: readonly { title: string; ownerId: string | null; done: boolean }[]): PostmortemInput => ({
    status: next,
    sections: Object.fromEntries(SECTION_KEYS.map((k) => [k, clean(sections[k])])) as Sections,
    tasks: tasks.map((x) => ({ title: clean(x.title).replace(/\n/g, ' ').trim(), ownerId: x.ownerId, done: x.done })),
  });

  const saveEdit = (): void => {
    if (edit === null) return;
    if (edit.tasks.some((x) => x.title.trim() === '')) { setShowErrors(true); return; }
    const current = knownStatus(status) ?? 'draft';
    send(cleanInput(current, edit.sections, edit.tasks), t('saved'));
  };

  const move = (next: KnownStatus): void => {
    if (pm === null) return;
    send(cleanInput(next, pm.sections, pm.tasks), t(next === 'review' ? 'savedReview' : next === 'published' ? 'savedPublished' : 'savedDraft'));
  };

  /** Opens an empty editor; nothing is stored until Save (the contract has no version, so an early PUT would only create a lost-update window). */
  const startEmpty = (): void => { startEdit(null); };

  const toggleTask = (index: number): void => {
    const known = knownStatus(status);
    if (pm === null || known === null || !isEditable(known)) return;
    send(cleanInput(known, pm.sections, pm.tasks.map((x, i) => (i === index ? { ...x, done: !x.done } : x))), t('saved'));
  };

  const runAi = (): void => {
    void run(
      () => source.draft(incidentId, aiAction.key()),
      'failDraft',
      (rec) => {
        aiAction.settle();
        setDialog(null);
        // the suggestion carries no tasks (and must not wipe the ones the person has): keep the editor's, or the saved ones
        const keep = edit !== null ? edit.tasks.map((x) => ({ title: x.title, ownerId: x.ownerId, done: x.done })) : (pm?.tasks ?? []);
        startEdit({ ...rec, tasks: keep }, true);
        setNotice(t('aiFilled'));
      },
      (error) => {
        aiAction.settle(error);
        // 409 ai_unavailable: AI off for the company or its region (T-082); the statuses are the earlier assumption (source.ts item 2)
        const off = isApiError(error) && (error.code === 'ai_unavailable' || error.status === 403 || error.status === 404 || error.status === 501);
        return off ? 'aiUnavailable' : null;
      },
    );
  };

  const askAi = (): void => {
    const sections = edit?.sections ?? pm?.sections;
    const taskCount = edit?.tasks.length ?? pm?.tasks.length ?? 0;
    const hasText = taskCount > 0 || (sections !== undefined && SECTION_KEYS.some((k) => sections[k].trim() !== ''));
    if (hasText) openDialog('ai');
    else runAi();
  };

  const labels = (record: PostmortemRecord) => ({
    title: t(statusKey(record.status)),
    status: t('statusLabel'),
    sections: Object.fromEntries(SECTION_KEYS.map((k) => [k, t(SECTION_LABEL[k])])) as Record<SectionKey, string>,
    tasks: t('tasksTitle'),
    noOwner: t('ownerNone'),
    ownerName,
  });

  const exportCopy = (): void => {
    if (pm === null || ctx === undefined) return;
    const text = toMarkdown(ctx, pm, labels(pm));
    const write = typeof navigator.clipboard === 'undefined' ? Promise.reject(new Error('no clipboard')) : navigator.clipboard.writeText(text);
    void write.then(() => { setNotice(t('exportCopied')); }, () => { setNotice(t('exportCopyFailed')); });
  };
  const exportFile = (): void => {
    if (pm === null || ctx === undefined) return;
    download(exportFileName(ctx.number), toMarkdown(ctx, pm, labels(pm)));
    setNotice(t('exportDownloaded'));
  };

  if (!valid) return <ErrorScreen kind="notFound" entity="incident" backTo="/incidents" />;
  const fatal = ctxQ.isError && ctxQ.data === undefined ? ctxQ.error : pmQ.isError && pmQ.data === undefined ? pmQ.error : null;
  const refreshFailed = (ctxQ.isError && ctxQ.data !== undefined) || (pmQ.isError && pmQ.data !== undefined);
  if (fatal !== null) {
    if (notFoundLike(fatal)) return <ErrorScreen kind="notFound" entity="incident" backTo="/incidents" />;
    if (forbiddenLike(fatal)) return <ErrorScreen kind="forbidden" />;
    return <ErrorScreen kind="server" error={fatal} headingLevel={2} onRetry={() => { void ctxQ.refetch(); void pmQ.refetch(); }} />;
  }
  if (ctx === undefined || pmQ.isPending) return <p role="status" className="pm-quiet pm-loading">{t('loading')}</p>;

  const label = `INC-${String(ctx.number)}`;
  const minutes = minutesBetween(ctx.startedAt, ctx.resolvedAt);
  const mtta = mttaText(ctx);
  const facts: readonly { l: string; v: string }[] = [
    { l: t('factDuration'), v: minutes === null ? (ctx.resolvedAt === null ? t('factOngoing') : t('factNone')) : durationText(t, minutes) },
    { l: t('factMtta'), v: mtta ?? t('factNone') },
    { l: t('factStarted'), v: format.dateTime(ctx.startedAt) },
    { l: t('factResolved'), v: ctx.resolvedAt === null ? t('factNone') : format.dateTime(ctx.resolvedAt) },
  ];

  const known = knownStatus(status);
  const editable = known !== null && isEditable(known);
  const next = transitions(status);
  const editing = edit !== null;
  // Q-13: AI off for the company or its region (the server says so in the incident) hides the AI controls
  const aiShown = ctx.aiOff !== true;
  const hasOwners = pm !== null && pm.tasks.some((x) => x.ownerId !== null);

  let body;
  if (editing) {
    body = (
      <form className="pm-form" onSubmit={(e) => { e.preventDefault(); }} aria-label={t('edit')}>
        {pm === null && <p className="pm-quiet">{t('notStored')}</p>}
        {dirty && <p className="pm-quiet" role="status">{t('unsaved')}</p>}
        <SectionsEdit sections={edit.sections} ai={edit.ai} disabled={busy} onChange={changeSection} />
        <TasksEdit tasks={edit.tasks} people={people} ownerName={ownerName} showErrors={showErrors} disabled={busy} onChange={changeTasks} nextKey={nextKey} />
      </form>
    );
  } else if (pm === null) {
    body = (
      <EmptyState
        icon={<FileText size={30} />}
        titleLevel={2}
        title={t('emptyTitle')}
        description={manage ? t('emptyText') : t('emptyTextReadOnly')}
        action={manage ? (
          <div className="pm-empty-actions">
            <Button variant="secondary" onClick={startEmpty}>{t('emptyStart')}</Button>
            {aiShown && <Button variant="ghost" icon={<Sparkle size={16} aria-hidden="true" />} onClick={askAi}>{t('aiDraft')}</Button>}
          </div>
        ) : undefined}
      />
    );
  } else {
    body = (
      <>
        <SectionsView sections={pm.sections} />
        <TasksView tasks={pm.tasks} ownerName={ownerName} canToggle={manage && editable} busy={busy} onToggle={toggleTask} />
        {hasOwners && peopleQ.isError && <p className="pm-quiet">{t('peopleFailed')}</p>}
      </>
    );
  }

  return (
    <div className="pm-page">
      <div className="pm-grid">
        <div className="pm-main">
          <Link to="/incidents/$incidentId" params={{ incidentId }} className="pm-back"><ArrowLeft size={16} aria-hidden="true" />{t('back')}</Link>
          <div className="pm-meta">
            <StatusTag label={t(statusKey(status))} status={status} />
            <span className="pm-meta-text">{label} · {clean(ctx.title)} · {format.date(ctx.startedAt, { day: 'numeric', month: 'short' })}</span>
          </div>
          <h1 ref={heading} tabIndex={-1} className="pm-title">{t('title')}</h1>
          <dl className="pm-facts">
            {facts.map((f) => (
              <div key={f.l} className="pm-fact"><dt>{f.l}</dt><dd>{f.v}</dd></div>
            ))}
          </dl>
          <p role="status" className="dz-sr-only pm-notice">{notice}</p>
          {refreshFailed && <Banner tone="problem" announce="polite" title={t('failRefresh')} action={<Button variant="ghost" onClick={() => { void ctxQ.refetch(); void pmQ.refetch(); }}>{t('retry')}</Button>} />}
          {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure)} />}
          {body}
        </div>

        <div className="pm-actions">
          {editing ? (
            <>
              <Button variant="primary" loading={busy} onClick={saveEdit}>{t('save')}</Button>
              <Button variant="ghost" disabled={busy} onClick={() => { if (dirty) openDialog('discard'); else { setEdit(null); setFocusHeading((n) => n + 1); } }}>{t('cancel')}</Button>
              {aiShown && (editable || pm === null) ? <Button variant="ghost" icon={<Sparkle size={16} aria-hidden="true" />} disabled={busy} onClick={askAi}>{t('aiDraft')}</Button> : null}
              {aiShown && <p className="pm-quiet">{t('aiDraftNote')}</p>}
            </>
          ) : (
            pm !== null && manage && (
              <>
                {editable && <Button variant="secondary" onClick={() => { startEdit(pm); }}>{t('edit')}</Button>}
                {next.includes('review') && <Button variant="secondary" loading={busy} onClick={() => { move('review'); }}>{t('toReview')}</Button>}
                {next.includes('published') && <Button variant="primary" disabled={busy} onClick={() => { openDialog('publish'); }}>{t('publish')}</Button>}
                {next.includes('draft') && <Button variant="ghost" loading={busy} onClick={() => { move('draft'); }}>{t('toDraft')}</Button>}
                {aiShown && editable && <Button variant="ghost" icon={<Sparkle size={16} aria-hidden="true" />} disabled={busy} onClick={askAi}>{t('aiDraft')}</Button>}
                {known === 'published' && <p className="pm-quiet">{t('readOnlyPublished')}</p>}
              </>
            )
          )}
          {pm !== null && !editing && (
            <div className="pm-export" role="group" aria-label={t('exportGroup')}>
              <Button variant="ghost" icon={<Copy size={16} aria-hidden="true" />} onClick={exportCopy}>{t('exportCopy')}</Button>
              <Button variant="ghost" icon={<DownloadSimple size={16} aria-hidden="true" />} onClick={exportFile}>{t('exportDownload')}</Button>
              <p className="pm-quiet">{t('exportHint')}</p>
            </div>
          )}
        </div>

        <aside className="pm-side" aria-label={t('timelineTitle')}>
          <Timeline events={ctx.events} startedAt={ctx.startedAt} />
        </aside>
      </div>

      {dialog === 'publish' && (
        <Confirm title={t('publishTitle')} text={t('publishText')} confirmLabel={t('publish')} cancelLabel={t('cancel')} busy={busy} failure={failure === null ? null : t(failure)} onConfirm={() => { move('published'); }} onClose={() => { setDialog(null); }} />
      )}
      {dialog === 'ai' && (
        <Confirm title={t('aiReplaceTitle')} text={t('aiReplaceText')} confirmLabel={t('aiReplaceConfirm')} cancelLabel={t('cancel')} busy={busy} failure={failure === null ? null : t(failure)} onConfirm={runAi} onClose={() => { setDialog(null); }} />
      )}
      {dialog === 'discard' && (
        <Confirm title={t('discardTitle')} text={t('discardText')} confirmLabel={t('discardConfirm')} cancelLabel={t('keepEditing')} busy={false} failure={null} onConfirm={() => { setEdit(null); setDialog(null); setFocusHeading((n) => n + 1); }} onClose={() => { setDialog(null); }} />
      )}
    </div>
  );
}

function Page() {
  const source = usePostmortemSource();
  const params: Record<string, unknown> = useParams({ strict: false });
  const incidentId = typeof params['incidentId'] === 'string' ? params['incidentId'] : '';
  if (source === null) return null;
  return <PostmortemView source={source} incidentId={incidentId} />;
}

export default Page;
