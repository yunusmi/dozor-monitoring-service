import { can } from '@dozor/core/config';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog } from '@dozor/ui/dialog';
import { EmptyState } from '@dozor/ui/empty-state';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { Tag } from '@dozor/ui/tag';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { RocketLaunch } from '@phosphor-icons/react/dist/ssr/RocketLaunch';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { isAbort, isApiError, queryKey, useActionKey, useApi, useFormat, useSession } from '../../app/public';
import { HISTORY_RESOURCE } from '../services/useServices';
import { mayHaveBeenApplied, QueryState, retryOnce, useDemoOrHttp } from '../slo/shared';
import { messages, type MessageKey } from './messages';
import { ServiceFrame, useServiceId } from './ServiceFrame';
import { createHttpServiceOpsSource, type DeployRow, type ServiceOpsSource } from './source';
import './deploys.css';

type T = ReturnType<typeof messages.useT>;

/** `deploys.mark` (rbac): engineer and up, and the environment in the member's scope. Unknown role or an environment outside the scope: no. */
export function canMarkDeploy(role: string | undefined, scope: readonly string[] | null, envId: string): boolean {
  return role !== undefined && can({ role, envScope: scope }, 'deploys.mark', { envIds: [envId] });
}

export function spanText(t: T, seconds: number): string {
  if (seconds >= 86_400) return t('spanDay', { count: Math.floor(seconds / 86_400) });
  if (seconds >= 3600) return t('spanHour', { count: Math.floor(seconds / 3600) });
  return t('spanMin', { count: Math.max(1, Math.round(seconds / 60)) });
}

function failureKey(error: unknown): MessageKey {
  if (isApiError(error)) {
    if (error.code === 'forbidden') return 'failForbidden';
    if (error.code === 'validation_failed') return 'failValidation';
  }
  return mayHaveBeenApplied(error) ? 'failMaybe' : 'failGeneric';
}

function MarkDialog({ source, serviceId, envs, defaultEnv, onClose, onDone, onStale }: { source: ServiceOpsSource; serviceId: string; envs: readonly { id: string; name: string }[]; defaultEnv: string; onClose: () => void; onDone: (row: DeployRow) => void; onStale: () => void }) {
  const t = messages.useT();
  const formId = useId();
  const action = useActionKey();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [version, setVersion] = useState('');
  const [env, setEnv] = useState(defaultEnv);
  const [errors, setErrors] = useState<{ version?: MessageKey; env?: MessageKey }>({});
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const v = version.trim();
    const next: typeof errors = {};
    if (v === '' || v.length > 100) next.version = 'errorVersion';
    if (!envs.some((e) => e.id === env)) next.env = 'errorEnv';
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setFailure(null);
    setBusy(true);
    try {
      const row = await source.mark({ serviceId, envId: env, version: v }, action.key());
      action.settle();
      onDone(row);
    } catch (error) {
      action.settle(error);
      if (!isAbort(error)) {
        if (mayHaveBeenApplied(error)) onStale();
        if (mounted.current) setFailure(failureKey(error));
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const err = (k: MessageKey | undefined): string | undefined => (k === undefined ? undefined : t(k));
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('markTitle')}
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>{t('save')}</Button>
        </>
      }
    >
      <form id={formId} className="dv-form" onSubmit={(e) => { void submit(e); }} noValidate>
        {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure)} />}
        <Field label={t('fieldVersion')} hint={t('hintVersion')} error={err(errors.version)} required>
          {(c) => <Input {...c} className="dv-mono" value={version} maxLength={100} disabled={busy} autoComplete="off" onChange={(e) => { setVersion(e.target.value); }} />}
        </Field>
        <Field label={t('fieldEnv')} error={err(errors.env)} required>
          {(c) => (
            <Select {...c} value={env} disabled={busy} onChange={(e) => { setEnv(e.target.value); }}>
              {envs.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
            </Select>
          )}
        </Field>
      </form>
    </Dialog>
  );
}

/**
 * K5: the deploys of a service with the "mark a deploy" dialog. The body of the Deploys tab of S3 (features/services) and of the page
 * /services/{id}/deploys. `name` is the service name of the heading.
 */
export function DeploysList({ source, serviceId, name }: { source: ServiceOpsSource; serviceId: string; name: string }) {
  const t = messages.useT();
  const format = useFormat();
  const client = useQueryClient();
  const { company, environment } = useSession();
  const envId = environment?.id ?? null;
  const orgId = company?.id ?? '';
  const key = queryKey({ orgId, envId }, 'service-ops', 'deploys', serviceId);
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => source.deploys(serviceId, envId, signal), retry: retryOnce });
  const [dialog, setDialog] = useState(false);
  const [notice, setNotice] = useState('');

  // environments the member may mark in: the session lists only those in scope, a limited member's scope IS that list
  const scope = company === null || company.unrestrictedScope ? null : company.environments.map((e) => e.id);
  const markable = (company?.environments ?? []).filter((e) => canMarkDeploy(company?.role, scope, e.id));
  // the deploys of this tab and the history of the service (K6), in every environment: a marked deploy is one of its events
  const stale = (): void => {
    void client.invalidateQueries({ queryKey: key });
    void client.invalidateQueries({ predicate: (q) => q.queryKey[0] === 'dozor' && q.queryKey[1] === orgId && q.queryKey[3] === HISTORY_RESOURCE && q.queryKey[4] === serviceId });
  };
  const texts = { loading: t('loading'), errorTitle: t('errorTitle'), errorText: t('errorText'), retry: t('retry') };
  const envName = new Map((company?.environments ?? []).map((e) => [e.id, e.name]));
  const defaultEnv = markable.find((e) => e.id === envId)?.id ?? markable[0]?.id ?? '';

  const state = QueryState({ query: list, texts });
  const rows = list.data ?? [];
  let body;
  if (state !== null) body = state;
  else if (rows.length === 0) {
    body = (
      <EmptyState
        icon={<RocketLaunch size={30} />}
        titleLevel={2}
        title={t('emptyDeploysTitle')}
        description={`${t('emptyDeploysText')} ${environment === null ? '' : t('emptyEnvNote', { env: environment.name })}`.trim()}
      />
    );
  } else {
    body = (
      <ul className="dp-list" aria-label={t('listLabel')}>
        {rows.map((d) => {
          const incident = d.firstIncident;
          return (
            <li key={d.id} className="dp-row">
              <Tag variant="neutral" className="dp-version" aria-label={t('versionLabel', { version: d.version })}>{d.version}</Tag>
              <span className="dp-main">
                <span className="dp-msg">{d.message ?? t('noValue')}</span>
                <span className="dp-meta">
                  {t('metaLine', { when: format.dateTime(d.atMs), source: d.source === 'ci' ? t('srcCi') : t('srcManual'), who: d.deployedBy })}
                  {envName.get(d.envId) !== undefined && ` · ${envName.get(d.envId) ?? ''}`}
                </span>
              </span>
              {incident === null && <span className="dp-after">{t('noIncident')}</span>}
              {incident !== null && incident !== undefined && <span className="dp-after dv-problem">{t('incidentAfter', { title: incident.title, span: spanText(t, incident.afterS) })}</span>}
            </li>
          );
        })}
      </ul>
    );
  }
  return (
    <>
      <div className="dv-head">
        <h2 className="dp-subtitle">{t('deploysHeading', { name })}</h2>
        {markable.length > 0 && <Button variant="secondary" className="dv-push" icon={<Plus size={16} aria-hidden="true" />} onClick={() => { setDialog(true); }}>{t('mark')}</Button>}
      </div>
      <p role="status" className="dz-sr-only dp-notice">{notice}</p>
      {body}
      {dialog && (
        <MarkDialog
          source={source}
          serviceId={serviceId}
          envs={markable.map((e) => ({ id: e.id, name: e.name }))}
          defaultEnv={defaultEnv}
          onStale={stale}
          onClose={() => { setDialog(false); }}
          onDone={(row) => { setDialog(false); setNotice(t('marked', { version: row.version })); stale(); }}
        />
      )}
    </>
  );
}

/** K5 as a page of its own (the section links of K3 lead here). `source` and `serviceId` are explicit parameters of the API: tests bring both. */
export function DeploysView({ source, serviceId }: { source: ServiceOpsSource; serviceId: string }) {
  return (
    <ServiceFrame source={source} serviceId={serviceId} current="deploys">
      {(name) => <DeploysList source={source} serviceId={serviceId} name={name} />}
    </ServiceFrame>
  );
}

/** The source of K5/K3: HTTP in the app, the fake in demo mode (null for a moment while it loads). Also used by the Deploys tab of S3. */
export function useServiceOpsSource(): ServiceOpsSource | null {
  const api = useApi();
  const loadDemo = import.meta.env.DEV && import.meta.env.MODE === 'demo' ? () => import('./fake').then((m) => m.createFakeServiceOpsSource()) : null;
  return useDemoOrHttp<ServiceOpsSource>(() => createHttpServiceOpsSource(api), loadDemo, [api]);
}

export default function DeploysPage() {
  const serviceId = useServiceId();
  const source = useServiceOpsSource();
  return source === null || serviceId === undefined ? null : <DeploysView source={source} serviceId={serviceId} />;
}
