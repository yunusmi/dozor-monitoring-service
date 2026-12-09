import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Checkbox } from '@dozor/ui/checkbox';
import { Dialog } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Name, Slug } from '@dozor/contracts/common';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { isApiError, useActionKey } from '../../app/public';
import { messages } from './messages';
import { takenField, type PageRow, type ServiceOption, type StatusPagesSource } from './source';

export interface ServicesLoad {
  readonly status: 'loading' | 'error' | 'ready';
  readonly services: readonly ServiceOption[];
  readonly retry: () => void;
}

/** Pick the services of one component. Changes apply on "Готово"; Cancel and Escape drop them. */
export function ServicesDialog({ componentName, selected, load, onClose, onDone }: {
  componentName: string;
  selected: readonly string[];
  load: ServicesLoad;
  onClose: () => void;
  onDone: (ids: readonly string[]) => void;
}) {
  const t = messages.useT();
  const [ids, setIds] = useState<readonly string[]>(selected);
  const known = new Set(load.services.map((s) => s.id));
  // an id the list no longer has (a deleted service) is kept and reported, never dropped silently
  const unknown = ids.filter((id) => !known.has(id));
  const toggle = (id: string, on: boolean): void => { setIds((cur) => (on ? [...cur, id] : cur.filter((x) => x !== id))); };
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('servicesTitle', { name: componentName })}
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" onClick={() => { onDone(ids); }}>{t('done')}</Button>
        </>
      }
    >
      {load.status === 'loading' && <p role="status" className="status-quiet dz-text-muted">{t('servicesLoading')}</p>}
      {load.status === 'error' && (
        <Banner tone="problem" announce="polite" title={t('servicesError')} action={<Button variant="secondary" onClick={load.retry}>{t('retry')}</Button>} />
      )}
      {load.status === 'ready' && load.services.length === 0 && <p className="status-quiet dz-text-muted">{t('servicesEmpty')}</p>}
      {load.status === 'ready' && load.services.length > 0 && (
        <fieldset className="status-services">
          <legend className="dz-sr-only">{t('servicesLegend', { name: componentName })}</legend>
          {load.services.map((s) => (
            <Checkbox key={s.id} label={s.name} checked={ids.includes(s.id)} onChange={(e) => { toggle(s.id, e.target.checked); }} />
          ))}
        </fieldset>
      )}
      {unknown.length > 0 && (
        <p className="status-quiet dz-text-muted">
          {t('servicesUnknown', { count: unknown.length })}{' '}
          <Button variant="ghost" onClick={() => { setIds((cur) => cur.filter((id) => known.has(id))); }}>{t('servicesDropUnknown')}</Button>
        </p>
      )}
    </Dialog>
  );
}

function slugFromName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

/** A new page: name and address. Components, domain and options are set in the editor afterwards. */
export function CreateDialog({ source, onClose, onDone, onStale }: {
  source: StatusPagesSource;
  onClose: () => void;
  onDone: (page: PageRow) => void;
  onStale: () => void;
}) {
  const t = messages.useT();
  const action = useActionKey();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<'failSlug' | 'failMaybe' | 'failForbidden' | 'fail' | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const nameError = name.trim() === '' ? 'errorNameRequired' : !Name.safeParse(name.trim()).success ? 'errorNameLong' : undefined;
  const slugError = Slug.safeParse(slug).success ? undefined : 'errorSlug';
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    setShown(true);
    if (nameError !== undefined || slugError !== undefined || busy) return;
    setBusy(true);
    setFailed(null);
    source.create({ name: name.trim(), slug }, action.key()).then(
      (page) => { action.settle(); onDone(page); },
      (error: unknown) => {
        action.settle(error);
        const maybe = !isApiError(error) || error.status >= 500 || error.status === 408 || error.mayHaveBeenApplied || error.code === 'invalid_response';
        if (maybe) onStale();
        if (!mounted.current) return;
        setBusy(false);
        setFailed(takenField(error) === 'slug' ? 'failSlug' : isApiError(error) && error.code === 'forbidden' ? 'failForbidden' : maybe ? 'failMaybe' : 'fail');
      },
    );
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('createTitle')}
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form="status-create-form" loading={busy}>{t('create')}</Button>
        </>
      }
    >
      <form id="status-create-form" className="status-form" onSubmit={submit} noValidate>
        {failed !== null && <Banner tone="problem" announce="assertive" title={t(failed)} />}
        <Field label={t('fieldName')} required {...(shown && nameError !== undefined ? { error: t(nameError) } : {})}>
          {(c) => <Input {...c} value={name} maxLength={120} autoComplete="off" onChange={(e) => { setName(e.target.value); if (!slugTouched) setSlug(slugFromName(e.target.value)); }} />}
        </Field>
        <Field label={t('fieldSlug')} hint={t('hintSlug')} required {...(shown && slugError !== undefined ? { error: t(slugError) } : {})}>
          {(c) => <Input {...c} value={slug} maxLength={40} autoComplete="off" spellCheck={false} onChange={(e) => { setSlugTouched(true); setSlug(e.target.value); }} />}
        </Field>
      </form>
    </Dialog>
  );
}
