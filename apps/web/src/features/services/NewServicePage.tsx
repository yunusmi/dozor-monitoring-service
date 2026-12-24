import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Checkbox } from '@dozor/ui/checkbox';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ErrorScreen, useActionKey, useSession } from '../../app/public';
import { AddressRow } from './AddressRow';
import { baseUrlIsValid, createRequestIsValid, type CreateEnvInput, type CreateRequest, type ServiceRecord } from './contract';
import { canCreate, needsAddress } from './logic';
import { cleanName, nameProblem, ownerProblem } from './nameRules';
import { messages } from './messages';
import { typeHintKey, typeIcon, typeLabelKey, WIZARD_TYPES } from './present';
import type { ServicesSource } from './source';
import { failureText, readServerProblem, useAllServices, useRefreshServices, type ServerProblem } from './useServices';
import { useServicesSource } from './useSource';
import './services.css';

const STEPS = [
  { title: 'wizardStep1', sub: 'wizardStep1Sub' },
  { title: 'wizardStep2', sub: 'wizardStep2Sub' },
  { title: 'wizardStep3', sub: 'wizardStep3Sub' },
  { title: 'wizardStep4', sub: 'wizardStep4Sub' },
] as const;

/** S5, step 1 "Type and addresses". The next steps (endpoints, dependencies, alerts) are other screens: the service is created here and the person lands on it. */
export function NewServiceView({ source }: { source: ServicesSource }) {
  const t = messages.useT();
  const { company } = useSession();
  const navigate = useNavigate();
  const refresh = useRefreshServices();
  const action = useActionKey();
  const all = useAllServices(source, canCreate(company));
  const formRef = useRef<HTMLFormElement>(null);

  const [type, setType] = useState<string>('http');
  const [name, setName] = useState('');
  const [owner, setOwner] = useState('');
  const [addresses, setAddresses] = useState<Readonly<Record<string, string>>>({});
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [submits, setSubmits] = useState(0);
  const [server, setServer] = useState<ServerProblem | null>(null);

  const envs = company?.environments ?? [];
  const address = needsAddress(type);
  const submitted = submits > 0;

  const mutation = useMutation({
    mutationFn: (request: CreateRequest): Promise<ServiceRecord> => source.create(request, action.key()),
    onSuccess: async (service) => {
      action.settle();
      await refresh();
      void navigate({ to: `/services/${encodeURIComponent(service.id)}` });
    },
    onError: (error) => {
      action.settle(error);
      const problem = readServerProblem(error);
      setServer(problem);
      // an unknown outcome: the service may be saved, so look at the server's list instead of guessing. Not awaited (T-460): an
      // awaited onError keeps the mutation pending, so the submit would stay busy for the whole re-read.
      if (problem.kind === 'unknown') void refresh();
    },
  });

  // after a failed submit the focus goes to the first field with a problem
  useEffect(() => {
    if (submits === 0) return;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [submits]);

  if (!canCreate(company)) {
    return <ErrorScreen kind="forbidden" />;
  }

  const nameError = nameProblem(name, all.data ?? []);
  const ownerError = ownerProblem(owner);
  const addressFor = (envId: string): string => (addresses[envId] ?? '').trim();
  const addressError = (envId: string): 'invalid' | null => (addressFor(envId) !== '' && !baseUrlIsValid(addressFor(envId)) ? 'invalid' : null);
  const filled = envs.filter((e) => addressFor(e.id) !== '');
  const anyInvalid = envs.some((e) => addressError(e.id) !== null);
  const noTarget = address ? filled.length === 0 : chosen.size === 0;

  const submit = (e: FormEvent): void => {
    e.preventDefault();
    setSubmits((n) => n + 1);
    if (mutation.isPending) return;
    if (nameError !== null || ownerError !== null || anyInvalid || noTarget) return;
    const entries: CreateEnvInput[] = address
      ? filled.map((env) => ({ env_id: env.id, base_url: addressFor(env.id), enabled: true }))
      : envs.filter((env) => chosen.has(env.id)).map((env) => ({ env_id: env.id, base_url: null, enabled: true }));
    const ownerClean = cleanName(owner);
    const request: CreateRequest = { name: cleanName(name), type, ...(ownerClean === '' ? {} : { owner_team: ownerClean }), envs: entries };
    // the contract's own schema has the last word: a request it would refuse is a client error and nothing is sent
    if (!createRequestIsValid(request)) {
      setServer({ kind: 'other' });
      return;
    }
    setServer(null);
    mutation.mutate(request);
  };

  const nameKey = { required: 'nameRequired', invalid: 'nameInvalid', taken: 'nameTaken' } as const;
  const nameText = server?.kind === 'conflict' ? t('nameTaken') : nameError !== null && (submitted || name !== '') && !(nameError === 'required' && !submitted) ? t(nameKey[nameError]) : null;
  const ownerText = ownerError === null ? null : t('ownerInvalid');
  const failure = server === null || server.kind === 'conflict' ? null : failureText(server, t);
  const touch = (id: string): void => { setTouched((s) => new Set(s).add(id)); };

  return (
    <div className="svc-wizard">
      <aside className="svc-steps" aria-label={t('wizardStepsLabel')}>
        <p className="svc-steps-title">{t('wizardTitle')}</p>
        <ol className="svc-steps-list">
          {STEPS.map((step, i) => (
            <li key={step.title} className={i === 0 ? 'svc-step svc-step-current' : 'svc-step'} aria-current={i === 0 ? 'step' : undefined}>
              <span className="svc-step-n" aria-hidden="true">{i + 1}</span>
              <span className="svc-step-text">
                <span className="svc-step-title">{t(step.title)}</span>
                <span className="svc-quiet">{t(step.sub)}</span>
                <span className="dz-sr-only">{i === 0 ? t('wizardStepCurrent') : t('wizardStepLater')}</span>
              </span>
            </li>
          ))}
        </ol>
      </aside>

      <form ref={formRef} className="svc-wizard-main" onSubmit={submit} noValidate>
        <div className="svc-wizard-head">
          <h1 className="svc-heading svc-heading-lg">{t('wizardHeading')}</h1>
          <p className="svc-quiet">{t('wizardLead')}</p>
        </div>

        {failure !== null && (
          <Banner tone="notice" icon={<Warning size={20} />} title={failure.title} announce="assertive">{failure.text}</Banner>
        )}

        <fieldset className="svc-types">
          <legend>{t('wizardTypeLabel')}</legend>
          <div className="svc-types-grid">
            {WIZARD_TYPES.map((id) => (
              <label key={id} className="svc-type">
                <input
                  type="radio"
                  name="svc-type"
                  className="dz-sr-only"
                  value={id}
                  checked={type === id}
                  onChange={() => { setType(id); setServer(null); }}
                />
                <span className="svc-type-icon-lg">{typeIcon(id, 22)}</span>
                <span className="svc-type-name">{t(typeLabelKey(id))}</span>
                <span className="svc-type-hint">{t(typeHintKey(id))}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="svc-two">
          <Field label={t('nameLabel')} hint={t('nameHint')} error={nameText} required>
            {(control) => <Input {...control} value={name} maxLength={200} autoComplete="off" onChange={(e) => { setName(e.target.value); setServer(null); }} />}
          </Field>
          <Field label={t('ownerLabel')} hint={t('ownerHint')} error={ownerText}>
            {(control) => <Input {...control} value={owner} maxLength={200} autoComplete="off" onChange={(e) => { setOwner(e.target.value); }} />}
          </Field>
        </div>

        {envs.length === 0 ? (
          <p className="svc-quiet" role="status">{t('wizardNoEnvs')}</p>
        ) : address ? (
          <fieldset className="svc-addresses">
            <legend>{t('addressesLabel')}</legend>
            <p className="svc-quiet">{t('addressesHint')}</p>
            {submitted && noTarget && !anyInvalid && <p className="svc-error" role="alert">{t('addressNeeded')}</p>}
            {envs.map((env) => (
              <AddressRow
                key={`${env.id}:${type}`}
                source={source}
                envId={env.id}
                envName={env.name}
                type={type}
                value={addresses[env.id] ?? ''}
                error={addressError(env.id) !== null && (submitted || touched.has(env.id)) ? t('addressInvalid') : null}
                onChange={(v) => { setAddresses((a) => ({ ...a, [env.id]: v })); setServer(null); }}
                onBlur={() => { touch(env.id); }}
              />
            ))}
          </fieldset>
        ) : (
          <fieldset className="svc-addresses">
            <legend>{t('envsLabel')}</legend>
            <p className="svc-quiet">{t('envsHint')}</p>
            {submitted && noTarget && <p className="svc-error" role="alert">{t('envNeeded')}</p>}
            {envs.map((env) => (
              <Checkbox
                key={env.id}
                label={env.name}
                checked={chosen.has(env.id)}
                onChange={(e) => {
                  const on = e.target.checked;
                  setChosen((s) => { const next = new Set(s); if (on) next.add(env.id); else next.delete(env.id); return next; });
                }}
              />
            ))}
          </fieldset>
        )}

        <div className="svc-actions">
          <Button variant="ghost" onClick={() => { void navigate({ to: '/services' }); }} disabled={mutation.isPending}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" className="svc-next" loading={mutation.isPending}>{mutation.isPending ? t('saving') : t('next')}</Button>
        </div>
      </form>
    </div>
  );
}

export default function NewServicePage() {
  const source = useServicesSource();
  return source === null ? null : <NewServiceView source={source} />;
}
