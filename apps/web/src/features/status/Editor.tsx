import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Textarea } from '@dozor/ui/textarea';
import { Toggle } from '@dozor/ui/toggle';
import { ArrowDown } from '@phosphor-icons/react/dist/ssr/ArrowDown';
import { ArrowUp } from '@phosphor-icons/react/dist/ssr/ArrowUp';
import { DotsSixVertical } from '@phosphor-icons/react/dist/ssr/DotsSixVertical';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Trash } from '@phosphor-icons/react/dist/ssr/Trash';
import { Wrench } from '@phosphor-icons/react/dist/ssr/Wrench';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, type DragEvent } from 'react';
import { isApiError } from '../../app/public';
import { ServicesDialog, type ServicesLoad } from './Dialogs';
import { DomainField, DomainStatus } from './DomainPanel';
import { domainState } from './domain';
import { isDirty, isValid, move, patchOf, validate, type ConflictField, type Draft, type DraftComponent } from './draft';
import { messages } from './messages';
import { takenField, type OptionToggles, type PageRow, type StatusPagesSource } from './source';
import { MAX_COMPONENTS } from '@dozor/contracts/status-pages';

export type SaveFailure = 'saveFail' | 'saveMaybe' | 'saveSlug' | 'saveDomainTaken' | 'saveForbidden' | 'saveValidation' | null;

export function saveFailureOf(error: unknown): Exclude<SaveFailure, null> {
  const taken = takenField(error);
  if (taken !== null) return taken === 'domain' ? 'saveDomainTaken' : 'saveSlug';
  if (isApiError(error)) {
    if (error.code === 'forbidden') return 'saveForbidden';
    if (error.code === 'validation_failed') return 'saveValidation';
    if (error.status >= 500 || error.status === 408 || error.mayHaveBeenApplied || error.code === 'invalid_response') return 'saveMaybe';
    return 'saveFail';
  }
  // no answer at all (network, timeout, an answer that does not parse): the change may have been applied
  return 'saveMaybe';
}

const TOGGLE_ROWS: readonly { key: keyof OptionToggles; label: 'optAuto' | 'optTemplate' | 'optSubscriptions' | 'optResponse' }[] = [
  { key: 'autoStatus', label: 'optAuto' },
  { key: 'criticalTemplate', label: 'optTemplate' },
  { key: 'subscriptions', label: 'optSubscriptions' },
  { key: 'showResponseTime', label: 'optResponse' },
];

const CONFLICT_LABEL = { name: 'conflictName', slug: 'conflictSlug', domain: 'conflictDomain', components: 'conflictComponents', options: 'conflictOptions' } as const;

let localKey = 0;

export function Editor({ source, page, draft, setDraft, canEdit, canDomain, services, elsewhere, onDiscard, onDirtyChange, onSaved, onStale, onVerified }: {
  source: StatusPagesSource;
  page: PageRow;
  draft: Draft;
  setDraft: (next: Draft | ((cur: Draft) => Draft)) => void;
  canEdit: boolean;
  canDomain: boolean;
  services: ServicesLoad;
  /** The saved page changed while this draft was open: the person chooses (reload the latest, or keep the edits). null: no change. */
  elsewhere: { conflicts: readonly ConflictField[]; reload: () => void; keep: () => void } | null;
  onDiscard: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onSaved: (row: PageRow) => void;
  onStale: () => void;
  onVerified: () => void;
}) {
  const t = messages.useT();
  const [shown, setShown] = useState(false);
  // drag and drop of a component by its grip (the mouse); the arrow buttons do the same from the keyboard, touch and a screen reader
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [overKey, setOverKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<SaveFailure>(null);
  const [notice, setNotice] = useState('');
  const [picking, setPicking] = useState<string | null>(null);
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const nameRefs = useRef(new Map<string, HTMLInputElement>());
  useEffect(() => {
    if (focusKey === null) return;
    nameRefs.current.get(focusKey)?.focus();
    setFocusKey(null);
  }, [focusKey]);

  const errors = validate(draft);
  const patch = patchOf(draft, page);
  const dirty = isDirty(draft, page);
  const valid = isValid(errors);
  // errors of a changed draft are shown at once: they are also the reason why Publish is unavailable
  const showErrors = shown || dirty;
  const serviceName = new Map(services.services.map((s) => [s.id, s.name]));
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  const domainRoleBlocked = !canDomain && patch.customDomain !== undefined;
  const blocked: 'blockedInvalid' | 'blockedDomainRole' | null = !dirty ? null : !valid ? 'blockedInvalid' : domainRoleBlocked ? 'blockedDomainRole' : null;
  const state = domainState(page, failedFor !== null && failedFor === page.customDomain);

  const setComps = (fn: (cur: readonly DraftComponent[]) => DraftComponent[]): void => { setDraft((d) => ({ ...d, components: fn(d.components) })); };
  const addComponent = (): void => {
    if (draft.components.length >= MAX_COMPONENTS) return;
    localKey += 1;
    const key = `new-${String(localKey)}`;
    setComps((cur) => [...cur, { key, name: '', serviceIds: [] }]);
    setFocusKey(key);
  };

  const dragStart = (key: string) => (e: DragEvent<HTMLElement>): void => {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', key);
    const row = e.currentTarget.closest('li');
    if (row !== null) e.dataTransfer.setDragImage(row, 16, 16);
    setDragKey(key);
  };
  const dragEnd = (): void => { setDragKey(null); setOverKey(null); };
  const drop = (key: string) => (e: DragEvent<HTMLElement>): void => {
    e.preventDefault();
    const from = dragKey;
    dragEnd();
    if (from === null || from === key) return;
    // indices are found at drop time in the latest list: a row removed meanwhile moves nothing
    setComps((cur) => {
      const a = cur.findIndex((x) => x.key === from);
      const b = cur.findIndex((x) => x.key === key);
      return a < 0 || b < 0 ? [...cur] : move(cur, a, b);
    });
  };

  const publish = (): void => {
    setShown(true);
    if (!canEdit || saving || !dirty || !valid) return;
    // a domain change is the admin's (fieldRoles of the contract): a patch the role may not send is never sent
    if (domainRoleBlocked) return;
    setSaving(true);
    setFailure(null);
    source.update(page.id, patch).then(
      (row) => {
        if (!mounted.current) return;
        setSaving(false);
        setShown(false);
        setNotice(t('saved'));
        onSaved(row);
      },
      (error: unknown) => {
        if (!mounted.current) return;
        setSaving(false);
        const kind = saveFailureOf(error);
        // after an unknown outcome the draft stays and the page is re-read: if the change was applied, the draft is clean
        if (kind === 'saveMaybe') onStale();
        setFailure(kind);
      },
    );
  };

  const picked = draft.components.find((c) => c.key === picking);
  const serviceText = (c: DraftComponent): string => {
    if (c.serviceIds.length === 0) return t('servicesNone');
    const names = c.serviceIds.map((id) => serviceName.get(id));
    if (services.status !== 'ready' || names.some((n) => n === undefined)) return t('servicesCount', { count: c.serviceIds.length });
    return names.join(', ');
  };

  return (
    <form className="status-editor" onSubmit={(e) => { e.preventDefault(); publish(); }} noValidate aria-label={t('editorLabel')}>
      {!canEdit && <Banner title={t('readOnlyTitle')}>{t('readOnlyText')}</Banner>}
      {elsewhere !== null && (
        <Banner
          announce="polite"
          title={t('elsewhereTitle')}
          action={
            <>
              <Button variant="secondary" onClick={elsewhere.reload}>{t('elsewhereReload')}</Button>
              <Button variant="ghost" onClick={elsewhere.keep}>{t('elsewhereKeep')}</Button>
            </>
          }
        >
          {elsewhere.conflicts.length === 0 ? t('elsewhereText') : t('elsewhereConflict', { fields: elsewhere.conflicts.map((f) => t(CONFLICT_LABEL[f])).join(', ') })}
        </Banner>
      )}
      {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure)} />}
      <div className="status-two">
        <Field label={t('fieldName')} required {...(showErrors && errors.name !== undefined ? { error: t(errors.name) } : {})}>
          {(c) => <Input {...c} value={draft.name} disabled={!canEdit} maxLength={120} autoComplete="off" onChange={(e) => { setDraft((d) => ({ ...d, name: e.target.value })); }} />}
        </Field>
        <DomainField
          value={draft.domain}
          onChange={(v) => { setDraft((d) => ({ ...d, domain: v })); }}
          error={showErrors || draft.domain !== '' ? errors.domain : undefined}
          canEdit={canEdit}
          canDomain={canDomain}
        />
      </div>
      <DomainStatus
        source={source}
        page={page}
        value={draft.domain}
        state={state}
        canVerify={canDomain}
        onVerified={onVerified}
        onFailedChange={(failed) => { setFailedFor(failed ? page.customDomain : null); }}
        onStale={onStale}
      />
      <Field label={t('fieldSlug')} hint={t('hintSlug')} required {...(showErrors && errors.slug !== undefined ? { error: t(errors.slug) } : {})}>
        {(c) => <Input {...c} value={draft.slug} disabled={!canEdit} maxLength={40} autoComplete="off" spellCheck={false} onChange={(e) => { setDraft((d) => ({ ...d, slug: e.target.value })); }} />}
      </Field>

      <section className="status-block" aria-labelledby="status-comps-title">
        <h2 id="status-comps-title" className="status-kicker">{t('componentsTitle')}</h2>
        {draft.components.length === 0 ? (
          <p className="status-quiet dz-text-muted">{t('componentsEmpty')}</p>
        ) : (
          <ul className="status-rows">
            {draft.components.map((c, i) => {
              const label = c.name.trim() === '' ? t('componentUnnamed') : c.name.trim();
              return (
                <li
                  key={c.key}
                  className={`status-row${dragKey === c.key ? ' is-drag' : ''}${overKey === c.key && dragKey !== c.key ? ' is-over' : ''}`}
                  data-testid={`status-row-${c.key}`}
                  {...(canEdit && dragKey !== null
                    ? {
                        onDragOver: (e: DragEvent<HTMLElement>) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOverKey(c.key); },
                        onDragLeave: () => { setOverKey((k) => (k === c.key ? null : k)); },
                        onDrop: drop(c.key),
                      }
                    : {})}
                >
                  {canEdit && (
                    <span className="status-grip" draggable onDragStart={dragStart(c.key)} onDragEnd={dragEnd} aria-hidden="true" title={t('dragHandle', { name: label })} data-testid={`status-grip-${c.key}`}>
                      <DotsSixVertical size={16} />
                    </span>
                  )}
                  <div className="status-row-main">
                    <Field label={<span className="dz-sr-only">{t('componentName')}</span>} {...(errors.components[c.key] !== undefined ? { error: t(errors.components[c.key] ?? 'errorComponentName') } : {})}>
                      {(ctl) => (
                        <Input
                          {...ctl}
                          ref={(el) => { if (el === null) nameRefs.current.delete(c.key); else nameRefs.current.set(c.key, el); }}
                          value={c.name}
                          disabled={!canEdit}
                          maxLength={120}
                          autoComplete="off"
                          placeholder={t('componentPlaceholder')}
                          onChange={(e) => { const v = e.target.value; setComps((cur) => cur.map((x) => (x.key === c.key ? { ...x, name: v } : x))); }}
                        />
                      )}
                    </Field>
                    <button type="button" className="status-svc" disabled={!canEdit} onClick={() => { setPicking(c.key); }} aria-label={t('servicesFor', { name: label, services: serviceText(c) })}>
                      <span className="status-svc-text">{serviceText(c)}</span>
                    </button>
                  </div>
                  {canEdit && (
                    <div className="status-row-actions">
                      <Button variant="ghost" icon={<ArrowUp size={16} aria-hidden="true" />} aria-label={t('moveUp', { name: label })} disabled={i === 0} onClick={() => { setComps((cur) => move(cur, i, i - 1)); }} />
                      <Button variant="ghost" icon={<ArrowDown size={16} aria-hidden="true" />} aria-label={t('moveDown', { name: label })} disabled={i === draft.components.length - 1} onClick={() => { setComps((cur) => move(cur, i, i + 1)); }} />
                      <Button variant="ghost" icon={<Trash size={16} aria-hidden="true" />} aria-label={t('removeComponent', { name: label })} onClick={() => { setComps((cur) => cur.filter((x) => x.key !== c.key)); }} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {errors.tooMany !== undefined && <p role="alert" className="status-error">{t(errors.tooMany)}</p>}
        {canEdit && (
          <div>
            <Button variant="secondary" icon={<Plus size={16} aria-hidden="true" />} disabled={draft.components.length >= MAX_COMPONENTS} onClick={addComponent}>{t('addComponent')}</Button>
          </div>
        )}
      </section>

      <section className="status-block" aria-labelledby="status-opts-title">
        <h2 id="status-opts-title" className="status-kicker">{t('optionsTitle')}</h2>
        <div className="status-opts">
          {TOGGLE_ROWS.map((r) => (
            <Toggle key={r.key} label={t(r.label)} checked={draft.toggles[r.key]} disabled={!canEdit} onChange={(next) => { setDraft((d) => ({ ...d, toggles: { ...d.toggles, [r.key]: next } })); }} />
          ))}
        </div>
        {(draft.toggles.criticalTemplate || errors.template !== undefined) && (
          <Field label={t('fieldTemplate')} hint={t('hintTemplate')} required={draft.toggles.criticalTemplate} {...(showErrors && errors.template !== undefined ? { error: t(errors.template) } : {})}>
            {(c) => <Textarea {...c} rows={4} value={draft.template} disabled={!canEdit} onChange={(e) => { setDraft((d) => ({ ...d, template: e.target.value })); }} />}
          </Field>
        )}
      </section>

      <p role="status" className="status-saved dz-text-muted">{saving ? t('saving') : dirty ? t('unsaved') : notice}</p>
      {blocked !== null && <p id="status-blocked" className="status-error">{t(blocked)}</p>}
      <div className="status-foot">
        {/* mockup P1: maintenance windows are planned on their own screen. A real link (middle click, a new tab) in the look of a ghost
            button; the router's leave guard asks first when the draft is dirty */}
        <Link to="/maintenance" className="dz-btn dz-btn-ghost"><Wrench size={16} aria-hidden="true" />{t('maintenance')}</Link>
        {canEdit && (
          <div className="status-foot-main">
            {dirty && !saving && <Button variant="ghost" onClick={() => { setShown(false); setFailure(null); onDiscard(); }}>{t('discard')}</Button>}
            <Button variant="primary" type="submit" loading={saving} disabled={!dirty || blocked !== null} aria-describedby={blocked === null ? undefined : 'status-blocked'}>{t('publish')}</Button>
          </div>
        )}
      </div>

      {picked !== undefined && (
        <ServicesDialog
          componentName={picked.name.trim() === '' ? t('componentUnnamed') : picked.name.trim()}
          selected={picked.serviceIds}
          load={services}
          onClose={() => { setPicking(null); }}
          onDone={(ids) => { setComps((cur) => cur.map((x) => (x.key === picked.key ? { ...x, serviceIds: [...ids] } : x))); setPicking(null); }}
        />
      )}
    </form>
  );
}

