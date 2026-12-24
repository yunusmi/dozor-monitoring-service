import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Select } from '@dozor/ui/select';
import { Toggle } from '@dozor/ui/toggle';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { AddressRow } from './AddressRow';
import { setEnvRequestIsValid, type SetEnvRequest } from './contract';
import { addressProblem, needsAddress, readSetEnvProblem, type SetEnvProblem } from './logic';
import { messages } from './messages';
import type { ServiceRow, ServicesSource } from './source';
import { isTerraform, useTerraformGuard } from './Terraform';
import { useRefreshServices } from './useServices';

export interface AddressDialogProps {
  source: ServicesSource;
  service: ServiceRow;
  /** The environments the member sees, in the order of the session. */
  envs: readonly { readonly id: string; readonly name: string }[];
  /** Where the dialog starts (the environment of the screen). */
  initialEnvId: string;
  onClose: () => void;
  /** Saved; `envName` names the environment for the status line. */
  onDone: (envName: string) => void;
}

type T = ReturnType<typeof messages.useT>;

/** The banner of a refusal that no field of the dialog can show. */
function problemBanner(t: T, problem: SetEnvProblem): { title: string; text: string; tone: 'notice' | 'problem' } | null {
  switch (problem) {
    case 'field': return null;
    case 'unknown': return { title: t('maybeSavedTitle'), text: t('addressMaybeText'), tone: 'notice' };
    case 'unconfirmed': return { title: t('addressUnconfirmedTitle'), text: t('addressUnconfirmedText'), tone: 'problem' };
    case 'limit': return { title: t('addressLimitTitle'), text: t('addressLimitText'), tone: 'problem' };
    case 'gone': return { title: t('addressGoneTitle'), text: t('addressGoneText'), tone: 'problem' };
    case 'forbidden': return { title: t('saveFailedTitle'), text: t('forbiddenText'), tone: 'problem' };
    case 'other': return { title: t('saveFailedTitle'), text: t('saveFailedText'), tone: 'problem' };
  }
}

/**
 * S3: the base URL of the service in one environment and its on/off switch (`PUT /services/{id}/envs/{env}`, T-389). The mockup shows
 * the address and "в staging и dev свои адреса" but no editor: the environment is picked inside the dialog. The address is judged as
 * the API judges it before anything is sent; the server's refusal of the address is shown at the field, the other refusals above it.
 * PUT is idempotent: after an unknown outcome the data is read again and saving again is safe; a re-read that holds what was sent ends
 * the dialog as a save does. Mounted only while open.
 */
export function AddressDialog({ source, service, envs, initialEnvId, onClose, onDone }: AddressDialogProps) {
  const t = messages.useT();
  const refresh = useRefreshServices();
  const formId = useId();
  const withAddress = needsAddress(service.type);
  const storedOf = (id: string) => service.envs.find((e) => e.env_id === id);
  const [envId, setEnvId] = useState(initialEnvId);
  const [value, setValue] = useState(() => storedOf(initialEnvId)?.base_url ?? '');
  const [enabled, setEnabled] = useState(() => storedOf(initialEnvId)?.enabled ?? true);
  const [touched, setTouched] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [problem, setProblem] = useState<SetEnvProblem | null>(null);
  // what the last save with an unknown outcome sent, set once the data is read again
  const [sent, setSent] = useState<{ envId: string; request: SetEnvRequest } | null>(null);
  // counts the member's touches of the form (edits, environment, tries); a re-read that started before one does not judge the save
  const edits = useRef(0);

  const stored = storedOf(envId);
  const clean = value.trim();
  const local = withAddress ? addressProblem(value) : null;
  // a type without an address keeps what is stored (null for a new entry)
  const baseUrl = withAddress ? clean : (stored?.base_url ?? null);
  const unchanged = stored !== undefined && stored.enabled === enabled && stored.base_url === baseUrl;
  const nameOf = (id: string): string => envs.find((e) => e.id === id)?.name ?? '';
  const managed = isTerraform(service.managed_by);
  const terraform = useTerraformGuard(managed);

  const mutation = useMutation({
    mutationFn: (v: { envId: string; request: SetEnvRequest }) => source.setEnv(service.id, v.envId, v.request),
    onSuccess: async (_saved, v) => {
      await refresh();
      onDone(nameOf(v.envId));
    },
    onError: (error, v) => {
      const next = readSetEnvProblem(error);
      setProblem(next);
      setSent(null);
      // the address may be saved: show what the server has now (the form keeps what was typed), then judge the re-read against what
      // was SENT (not the form, which may have been edited meanwhile). Not awaited (T-460): an awaited onError keeps the mutation
      // pending, so the dialog would stay locked («Сохраняем…», Cancel and the fields disabled) for the whole re-read.
      if (next === 'unknown') {
        const at = edits.current;
        void refresh().then(() => {
          // the member went on editing (or tried again) meanwhile: the form is theirs now, a later read must not close it
          if (edits.current === at) setSent(v);
        });
      }
    },
  });
  // T-457: the re-read after an unknown outcome holds what was sent: the save did land. The problem is over, and the dialog ends as a
  // normal save does (onDone with the environment: closed, the status line says it is saved), instead of staying open with a banner.
  // Only until the member touches the form again (an edit, another environment, a new try): from then on a background read that brings
  // the sent value (the first request finished late) never closes the dialog under their input or an open Terraform question.
  const landedEntry = sent === null ? undefined : storedOf(sent.envId);
  const landed = problem === 'unknown' && sent !== null && landedEntry !== undefined
    && landedEntry.base_url === sent.request.base_url && landedEntry.enabled === sent.request.enabled;
  const finished = useRef(false);
  const landedEnvName = sent === null ? '' : nameOf(sent.envId);
  useEffect(() => {
    if (!landed || finished.current) return;
    finished.current = true;
    onDone(landedEnvName);
  }, [landed, landedEnvName, onDone]);

  const edited = (): void => {
    edits.current += 1;
    setSent(null);
  };

  const pickEnv = (id: string): void => {
    edited();
    const entry = storedOf(id);
    setEnvId(id);
    setValue(entry?.base_url ?? '');
    setEnabled(entry?.enabled ?? true);
    setTouched(false);
    setSubmitted(false);
    setProblem(null);
  };

  const submit = (e: FormEvent): void => {
    e.preventDefault();
    setSubmitted(true);
    // a new try (perhaps a Terraform question first) is the member's: no late read closes the dialog under it
    edited();
    if (mutation.isPending || local !== null || unchanged) return;
    const request: SetEnvRequest = { base_url: baseUrl, enabled };
    // the contract's own schema has the last word: a request it would refuse is a client error, and nothing is sent
    if (!setEnvRequestIsValid(request)) {
      setProblem('other');
      return;
    }
    // Q-124: a Terraform service is saved only after the person agrees that the next apply may overwrite the change (no refusal)
    terraform.guard(() => {
      setProblem(null);
      mutation.mutate({ envId, request });
    });
  };

  let addressError: string | null = null;
  if (problem === 'field') addressError = t('addressRefused');
  else if (local !== null && (submitted || (touched && local !== 'addressRequired'))) addressError = t(local);
  // a save proven by the re-read is no problem any more (the dialog is closing, see `landed`)
  const banner = problem === null || landed ? null : problemBanner(t, problem);

  return (
    <>
      <Dialog
        open
        onClose={() => { if (!mutation.isPending) onClose(); }}
        title={t('addressTitle', { name: service.name })}
        actions={
          <>
            <Button variant="ghost" onClick={onClose} disabled={mutation.isPending}>{t('cancel')}</Button>
            <Button variant="primary" type="submit" form={formId} loading={mutation.isPending} disabled={unchanged}>
              {mutation.isPending ? t('addressSaving') : t('addressSave')}
            </Button>
          </>
        }
      >
        <form id={formId} className="svc-form" onSubmit={submit} noValidate>
          {banner !== null && <Banner tone={banner.tone} icon={<Warning size={20} />} title={banner.title} announce="assertive">{banner.text}</Banner>}
          <Field label={t('addressEnvLabel')} hint={t('addressEnvHint')}>
            {(control) => (
              <Select {...control} value={envId} disabled={mutation.isPending} onChange={(e) => { pickEnv(e.target.value); }}>
                {envs.map((env) => <option key={env.id} value={env.id}>{env.name}</option>)}
              </Select>
            )}
          </Field>
          {withAddress ? (
            <AddressRow
              key={envId}
              source={source}
              envId={envId}
              envName={nameOf(envId)}
              type={service.type}
              value={value}
              error={addressError}
              onChange={(next) => { setValue(next); edited(); if (problem === 'field') setProblem(null); }}
              onBlur={() => { setTouched(true); }}
            />
          ) : (
            <p className="svc-quiet">{t('addressNoAddress')}</p>
          )}
          <div className="svc-switch">
            <Toggle checked={enabled} onChange={(on) => { setEnabled(on); edited(); }} label={t('addressEnabled')} disabled={mutation.isPending} aria-describedby={`${formId}-enabled`} />
            <p id={`${formId}-enabled`} className="svc-quiet">{t('addressEnabledHint')}</p>
          </div>
          {withAddress && <p className="svc-quiet">{t('addressSslNote')}</p>}
          {managed && <p className="svc-quiet">{t('terraformChange')}</p>}
          {unchanged && !landed && <p className="svc-quiet">{t('addressUnchanged')}</p>}
        </form>
      </Dialog>
      {/* a sibling, not a child: no event of the question bubbles through the form of the dialog under it */}
      {terraform.dialog}
    </>
  );
}
