import { Button } from '@dozor/ui/button';
import { Checkbox } from '@dozor/ui/checkbox';
import { Field } from '@dozor/ui/field';
import { Select } from '@dozor/ui/select';
import { Tag } from '@dozor/ui/tag';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Trash } from '@phosphor-icons/react/dist/ssr/Trash';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { useEffect, useId, useRef } from 'react';
import { CHECK_KINDS, SEVERITIES } from './contract';
import { messages } from './messages';
import { MAX_BINDINGS, newBinding, type BindingDraft, type Directory } from './model';
import { bindingServiceText, issueText, kindText, severityText } from './present';

export interface BindingsCardProps {
  bindings: readonly BindingDraft[];
  appliesNowhere: boolean;
  /** null: the member may not read the company's services (limited scope): placeholders instead of names. */
  directory: Directory | null;
  readOnly: boolean;
  /** Error codes per binding index and of the list itself; shown only after a first save attempt. */
  bindingErrors: ReadonlyMap<number, readonly string[]>;
  listErrors: readonly string[];
  onChange: (next: { bindings: readonly BindingDraft[]; appliesNowhere: boolean }) => void;
  /** Said to a screen reader after a rule is added or removed. */
  onAnnounce: (text: string) => void;
}

const ANY = '';

/** "Где применяется" of R2: the rules (service, kind of check, severity; empty = any) by which incidents get this policy. */
export function BindingsCard({ bindings, appliesNowhere, directory, readOnly, bindingErrors, listErrors, onChange, onAnnounce }: BindingsCardProps) {
  const t = messages.useT();
  const titleId = useId();
  const listErrorId = useId();
  const full = bindings.length >= MAX_BINDINGS;
  const addRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  // after an add the person is on the new rule's first field; after a delete, on the add button (the deleted row is gone)
  const pendingFocus = useRef<{ kind: 'new' } | { kind: 'add' } | null>(null);
  useEffect(() => {
    const p = pendingFocus.current;
    if (p === null) return;
    pendingFocus.current = null;
    if (p.kind === 'add') addRef.current?.focus();
    else [...(listRef.current?.querySelectorAll<HTMLSelectElement>('select[data-binding-first]') ?? [])].at(-1)?.focus();
  }, [bindings]);

  const setAt = (i: number, next: BindingDraft): void => { onChange({ bindings: bindings.map((b, j) => (j === i ? next : b)), appliesNowhere }); };
  const add = (): void => {
    if (full) return;
    pendingFocus.current = { kind: 'new' };
    // a rule added takes back "applies nowhere": removing every rule later asks for the choice again
    onChange({ bindings: [...bindings, newBinding()], appliesNowhere: false });
    onAnnounce(t('bindingAdded', { n: bindings.length + 1 }));
  };
  const removeAt = (i: number): void => {
    pendingFocus.current = { kind: 'add' };
    onChange({ bindings: bindings.filter((_, j) => j !== i), appliesNowhere });
    onAnnounce(t('bindingRemoved', { n: i + 1 }));
  };

  if (readOnly) {
    return (
      <section className="policies-panel-block" aria-labelledby={titleId}>
        <h2 id={titleId} className="policies-kicker">{t('appliesTitle')}</h2>
        {bindings.length === 0 ? (
          <p className="policies-quiet dz-text-muted">{t('appliesNone')}</p>
        ) : (
          <ul className="policies-bindings" aria-label={t('bindingsLabel')}>
            {bindings.map((b) => (
              <li key={b.key}>
                <span>{bindingServiceText(b.serviceId, directory, t)} · {b.checkKind === null ? t('bindAnyKind') : kindText(b.checkKind, t)}</span>
                <Tag variant="neutral">{severityText(b.severity, t)}</Tag>
              </li>
            ))}
          </ul>
        )}
      </section>
    );
  }

  const services = directory?.services ?? [];
  return (
    <section className="policies-panel-block" aria-labelledby={titleId}>
      <h2 id={titleId} className="policies-kicker">{t('appliesTitle')}</h2>
      <p className="policies-hint dz-text-muted">{t('appliesHint')}</p>
      {bindings.length > 0 && (
        <ol ref={listRef} className="policies-binding-list" aria-label={t('bindingsLabel')}>
          {bindings.map((b, i) => {
            const n = i + 1;
            const errors = bindingErrors.get(i) ?? [];
            // the same rule twice or a value outside the contract is about the whole rule; an unknown service only about the service
            const wholeBad = errors.includes('binding_duplicate') || errors.includes('binding_bad_value');
            // a bound service the list does not have (gone, or not listed) stays selectable as what it is, never silently "any"
            const lost = b.serviceId !== null && !services.some((s) => s.id === b.serviceId);
            const legendId = `${titleId}-b${String(i)}`;
            const errorId = `${legendId}-err`;
            const named = (c: { 'aria-labelledby': string; 'aria-describedby': string | undefined }) => ({
              'aria-labelledby': `${legendId} ${c['aria-labelledby']}`,
              'aria-describedby': [c['aria-describedby'], errors.length > 0 ? errorId : undefined].filter((x): x is string => x !== undefined).join(' ') || undefined,
            });
            return (
              <li key={b.key}>
                <fieldset className={errors.length > 0 ? 'policies-binding policies-binding-bad' : 'policies-binding'}>
                  <legend id={legendId} className="policies-binding-title">{t('bindingTitle', { n })}</legend>
                  <Button variant="ghost" className="policies-binding-x" icon={<Trash size={16} aria-hidden="true" />} aria-label={t('removeBinding', { n })} onClick={() => { removeAt(i); }} />
                  <Field label={t('bindServiceLabel')}>
                    {(c) => (
                      <Select {...c} {...named(c)} data-binding-first="" invalid={errors.length > 0} value={b.serviceId ?? ANY} onChange={(e) => { setAt(i, { ...b, serviceId: e.target.value === ANY ? null : e.target.value }); }}>
                        <option value={ANY}>{t('bindAnyService')}</option>
                        {lost && b.serviceId !== null && <option value={b.serviceId}>{t('bindServiceUnknown')}</option>}
                        {services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                      </Select>
                    )}
                  </Field>
                  <Field label={t('bindKindLabel')}>
                    {(c) => (
                      <Select {...c} {...named(c)} invalid={wholeBad} value={b.checkKind ?? ANY} onChange={(e) => { setAt(i, { ...b, checkKind: e.target.value === ANY ? null : e.target.value }); }}>
                        <option value={ANY}>{t('bindAnyKindOption')}</option>
                        {CHECK_KINDS.map((k) => <option key={k} value={k}>{kindText(k, t)}</option>)}
                      </Select>
                    )}
                  </Field>
                  <Field label={t('bindSeverityLabel')}>
                    {(c) => (
                      <Select {...c} {...named(c)} invalid={wholeBad} value={b.severity ?? ANY} onChange={(e) => { setAt(i, { ...b, severity: e.target.value === ANY ? null : e.target.value }); }}>
                        <option value={ANY}>{t('sevAnyOption')}</option>
                        {SEVERITIES.map((s) => <option key={s} value={s}>{severityText(s, t)}</option>)}
                      </Select>
                    )}
                  </Field>
                  {errors.length > 0 && (
                    <ul id={errorId} className="policies-errors policies-binding-errors">
                      {errors.map((code) => <li key={code}><WarningCircle size={14} aria-hidden="true" /> {issueText(code, t)}</li>)}
                    </ul>
                  )}
                </fieldset>
              </li>
            );
          })}
        </ol>
      )}
      <div className="policies-addlevel">
        <Button ref={addRef} variant="secondary" icon={<Plus size={16} aria-hidden="true" />} disabled={full} onClick={add}>{t('addBinding')}</Button>
        {full && <span className="policies-quiet dz-text-muted">{t('bindingsLimit', { max: MAX_BINDINGS })}</span>}
      </div>
      {bindings.length === 0 && (
        <div className="policies-nowhere">
          <p className="policies-quiet dz-text-muted">{t('appliesNowhereNote')}</p>
          <Checkbox
            label={t('appliesNowhere')}
            checked={appliesNowhere}
            aria-invalid={listErrors.length > 0 ? true : undefined}
            aria-describedby={listErrors.length > 0 ? listErrorId : undefined}
            onChange={(e) => { onChange({ bindings, appliesNowhere: e.target.checked }); }}
          />
        </div>
      )}
      {listErrors.length > 0 && (
        <ul id={listErrorId} className="policies-errors">
          {listErrors.map((code) => <li key={code}><WarningCircle size={14} aria-hidden="true" /> {issueText(code, t)}</li>)}
        </ul>
      )}
    </section>
  );
}
