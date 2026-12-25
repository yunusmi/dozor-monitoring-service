import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Checkbox } from '@dozor/ui/checkbox';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Segmented } from '@dozor/ui/segmented';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { X } from '@phosphor-icons/react/dist/ssr/X';
import { useRef, useState, type FormEvent } from 'react';
import { storageRegions, useActionKey, useSessionActions } from '../../app/public';
import { PRODUCTION_KEY, type EnvInput, type Region } from './contract';
import { messages, type OnboardingT } from './messages';
import { useFocusOnMount } from './focus';
import { keyMayRenew, outcomeOf } from './outcome';
import { browserZone, companyNameProblem, customEnv, knownZones, PRESET_ENVS, slugPreview, zoneProblem, type EnvProblem } from './rules';
import type { OnboardingSource } from './source';

type Size = 'small' | 'medium' | 'large';

const nameText = (t: OnboardingT, problem: ReturnType<typeof companyNameProblem>): string | undefined =>
  problem === 'empty' ? t('companyNameEmpty') : problem === 'long' ? t('companyNameLong') : problem === 'invalid' ? t('companyNameInvalid') : undefined;

const envProblemText = (t: OnboardingT, problem: Exclude<EnvProblem, null>): string =>
  problem === 'duplicate' ? t('envCustomDuplicate') : problem === 'limit' ? t('envCustomLimit') : t('envCustomInvalid');

/** O2: company name, region, time zone, environments. Creates the company once; a retry after an unknown outcome repeats the same request. */
export function CompanyStep({ source, onDone }: { source: OnboardingSource; onDone: () => void }) {
  const t = messages.useT();
  const actions = useSessionActions();
  const action = useActionKey();
  const [name, setName] = useState('');
  const [zone, setZone] = useState(browserZone());
  const regions = storageRegions();
  const [region, setRegion] = useState<Region | ''>('');
  const [envs, setEnvs] = useState<readonly EnvInput[]>([PRESET_ENVS[0] as EnvInput, PRESET_ENVS[1] as EnvInput]);
  const [size, setSize] = useState<Size>('small');
  const [custom, setCustom] = useState<string | null>(null);
  const [customProblem, setCustomProblem] = useState<Exclude<EnvProblem, null> | null>(null);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // after an unknown outcome the company may exist: the form is frozen and a retry repeats the same request with the same key
  const [frozen, setFrozen] = useState(false);
  const heading = useFocusOnMount<HTMLHeadingElement>();
  // once the company exists, a retry only reloads the session: it never creates a second one
  const created = useRef(false);

  const nameProblem = companyNameProblem(name);
  const zoneBad = zoneProblem(zone);
  const regionMissing = regions.length > 1 && region === '';
  const valid = nameProblem === null && !zoneBad && !regionMissing;
  const slug = slugPreview(name);
  const zones = knownZones();

  const toggle = (env: EnvInput, on: boolean): void => {
    setEnvs((cur) => (on ? [...cur, env] : cur.filter((e) => e.key !== env.key)));
  };

  const addCustom = (): void => {
    const made = customEnv(custom ?? '', envs);
    if (made.env === null) {
      setCustomProblem(made.problem);
      return;
    }
    setEnvs((cur) => [...cur, made.env]);
    setCustom(null);
    setCustomProblem(null);
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setTouched(true);
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (!created.current) {
        await source.createCompany({ name: name.trim(), ...(region === '' ? {} : { region }), timezone: zone.trim(), environments: envs }, action.key());
        action.settle();
        created.current = true;
      }
      await actions.refresh();
      onDone();
    } catch (e) {
      if (keyMayRenew(e)) action.settle(e);
      const outcome = outcomeOf(e);
      // the lock follows the latest answer: an unknown one keeps the same key and the same form, a definite one lets the person fix it
      setFrozen(outcome === 'maybe');
      setError(outcome === 'maybe' ? t('companyMaybeDone') : outcome === 'conflict' ? t('companyConflict') : outcome === 'forbidden' ? t('companyForbidden') : t('companyFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="ob-step ob-narrow" noValidate onSubmit={(e) => { void submit(e); }} aria-busy={busy}>
      <header className="ob-head">
        <h1 className="ob-h1" tabIndex={-1} ref={heading}>{t('companyTitle')}</h1>
        <p className="ob-lead dz-text-muted">{t('companyText')}</p>
      </header>
      <fieldset className="ob-lockset" disabled={frozen || busy}>
      <div className="ob-grid2">
        <Field label={t('companyName')} required error={touched ? nameText(t, nameProblem) : undefined}>
          {(control) => <Input {...control} value={name} maxLength={160} autoComplete="organization" onChange={(e) => { setName(e.target.value); }} />}
        </Field>
        <Field label={t('companyAddress')} hint={t('companyAddressHint')}>
          {(control) => (
            <output id={control.id} aria-describedby={control['aria-describedby']} className="ob-address">
              <span className="dz-text-muted">app.dozor.run/</span>
              {slug === '' ? <span className="dz-text-muted">{t('companyAddressNone')}</span> : slug}
            </output>
          )}
        </Field>
      </div>
      <Field label={t('zone')} required error={touched && zoneBad ? t('zoneInvalid') : undefined}>
        {(control) => (
          <>
            <Input {...control} value={zone} list="ob-zones" autoComplete="off" spellCheck={false} onChange={(e) => { setZone(e.target.value); }} />
            <datalist id="ob-zones">{zones.map((z) => <option key={z} value={z} />)}</datalist>
          </>
        )}
      </Field>
      {regions.length > 1 && <Field label={t('regionLabel')} required hint={t('regionHint')} error={touched && regionMissing ? t('regionRequired') : undefined}>
        {(control) => (
          <Segmented<Region | ''>
            {...control}
            value={region}
            onChange={setRegion}
            options={regions.map((r) => ({ value: r, label: r === 'ru' ? t('regionRu') : t('regionEu') }))}
          />
        )}
      </Field>}
      <fieldset className="ob-fieldset">
        <legend className="ob-legend">{t('envsLabel')}</legend>
        <div className="ob-chips">
          {PRESET_ENVS.map((env) => {
            const locked = env.key === PRODUCTION_KEY;
            return (
              <Checkbox
                key={env.key}
                label={env.name}
                checked={envs.some((e) => e.key === env.key)}
                disabled={locked}
                {...(locked ? { 'aria-describedby': 'ob-prod-note' } : {})}
                onChange={(e) => { toggle(env, e.target.checked); }}
              />
            );
          })}
          {envs.filter((e) => !PRESET_ENVS.some((p) => p.key === e.key)).map((env) => (
            <span key={env.key} className="ob-chip">
              {env.name}
              <button type="button" className="ob-chip-x" aria-label={t('envRemove', { name: env.name })} onClick={() => { toggle(env, false); }}><X size={12} aria-hidden="true" /></button>
            </span>
          ))}
          {custom === null && (
            <Button variant="ghost" type="button" onClick={() => { setCustom(''); }}><Plus size={14} aria-hidden="true" />{t('envCustom')}</Button>
          )}
        </div>
        <span id="ob-prod-note" className="ob-note dz-text-muted">{t('envProductionLocked')}. {t('envsHint')}</span>
        {custom !== null && (
          <div className="ob-custom">
            <Field label={t('envCustomName')} error={customProblem === null ? undefined : envProblemText(t, customProblem)}>
              {(control) => (
                <Input
                  {...control}
                  value={custom}
                  autoFocus
                  onChange={(e) => { setCustom(e.target.value); setCustomProblem(null); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCustom(); } }}
                />
              )}
            </Field>
            <Button type="button" variant="secondary" onClick={addCustom}>{t('envCustomAdd')}</Button>
          </div>
        )}
      </fieldset>
      <Field label={t('sizeLabel')} hint={t('sizeHint')}>
        {(control) => (
          <Segmented<Size>
            {...control}
            value={size}
            onChange={setSize}
            options={[{ value: 'small', label: t('sizeSmall') }, { value: 'medium', label: t('sizeMedium') }, { value: 'large', label: t('sizeLarge') }]}
          />
        )}
      </Field>
      </fieldset>
      {error !== null && <Banner tone="problem" announce="assertive" title={error} />}
      <div className="ob-actions">
        <Button type="submit" variant="primary" loading={busy} className="ob-end">{busy ? t('companyCreating') : t('next')}</Button>
      </div>
    </form>
  );
}
