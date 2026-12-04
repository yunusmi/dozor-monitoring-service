import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { At } from '@phosphor-icons/react/dist/ssr/At';
import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { Database } from '@phosphor-icons/react/dist/ssr/Database';
import { Globe } from '@phosphor-icons/react/dist/ssr/Globe';
import { HardDrives } from '@phosphor-icons/react/dist/ssr/HardDrives';
import { Heartbeat } from '@phosphor-icons/react/dist/ssr/Heartbeat';
import { Lightning } from '@phosphor-icons/react/dist/ssr/Lightning';
import { Lock } from '@phosphor-icons/react/dist/ssr/Lock';
import { Plug } from '@phosphor-icons/react/dist/ssr/Plug';
import { Stack } from '@phosphor-icons/react/dist/ssr/Stack';
import { Tray } from '@phosphor-icons/react/dist/ssr/Tray';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { ErrorScreen, hasRole, isAbort, isApiError, queryKey, useActionKey, useApi, useSession } from '../../app/public';
import { CommonFields, type AgentsState, type EnvOption } from './CommonFields';
import { CHECK_KINDS, type CheckKind, type TestOutcome } from './contract';
import { KindFields, type SecretsState } from './Fields';
import { HttpFields } from './HttpFields';
import { messages } from './messages';
import { build, fieldFromApi, newDraft, signature, SPECS, testBody, type Draft, type Errors, type MessageKey } from './model';
import { createHttpCheckFormSource, type CheckFormSource } from './source';
import { TestPanel, type FromOption, type TestState } from './TestPanel';
import './checks.css';

const KIND_ICON: Readonly<Record<CheckKind, ComponentType<{ size?: number; 'aria-hidden'?: boolean }>>> = {
  http: Globe,
  ssl: Lock,
  dns: At,
  tcp: Plug,
  postgres: Database,
  redis: Lightning,
  rabbitmq: Tray,
  kafka: Stack,
  k8s: Cube,
  node: HardDrives,
  heartbeat: Heartbeat,
};
const KIND_LABEL: Readonly<Record<CheckKind, MessageKey>> = {
  http: 'kindHttp',
  ssl: 'kindSsl',
  dns: 'kindDns',
  tcp: 'kindTcp',
  postgres: 'kindPostgres',
  redis: 'kindRedis',
  rabbitmq: 'kindRabbitmq',
  kafka: 'kindKafka',
  k8s: 'kindK8s',
  node: 'kindNode',
  heartbeat: 'kindHeartbeat',
};
const REGION_LABEL: Readonly<Record<string, MessageKey>> = { fra: 'regionFra', hel: 'regionHel', msk: 'regionMsk' };

const serviceKey = (orgId: string, serviceId: string): readonly unknown[] => queryKey({ orgId, envId: null }, 'services', 'check-form', serviceId);

/**
 * Is the outcome of an unsafe request unknown? The same rule as the Idempotency-Key of the app layer (`keyIsSettled`, not exported through
 * app/public): 5xx, 408, `idempotency_in_progress`, `mayHaveBeenApplied` (an unreadable 2xx is `invalid_response`) and any failure that
 * is not an API answer (network, timeout) are unknown. Only a definite 4xx answer is a refusal.
 */
export function outcomeUnknown(error: unknown): boolean {
  if (!isApiError(error)) return true;
  return error.status >= 500 || error.status === 408 || error.code === 'idempotency_in_progress' || error.code === 'invalid_response' || error.mayHaveBeenApplied;
}

/** A refusal (4xx) is final; only a flaky network or a 5xx is worth one more try of a read. */
const retryRead = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

export interface CheckFormProps {
  readonly source: CheckFormSource;
  readonly serviceId: string;
  /** The clock (tests inject it): the schedule of a heartbeat is judged against it. */
  readonly now?: () => number;
}

type Done = { readonly outcome: TestOutcome; readonly sig: string };

/** S4 / G1 / K1: a new check of a service. Save is possible only after a successful test of exactly these settings. */
export function CheckFormView({ source, serviceId, now = Date.now }: CheckFormProps) {
  const t = messages.useT();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const scope = { orgId, envId: null } as const;
  const allowed = hasRole(company?.role, 'engineer');

  const service = useQuery({
    queryKey: serviceKey(orgId, serviceId),
    queryFn: ({ signal }) => source.service(serviceId, signal),
    enabled: allowed,
    retry: retryRead,
  });
  const agents = useQuery({
    queryKey: queryKey(scope, 'agents', 'for-check-form'),
    queryFn: ({ signal }) => source.agents(signal),
    enabled: allowed,
    retry: false,
  });
  const secrets = useQuery({
    queryKey: queryKey(scope, 'secrets', 'names-for-check-form'),
    queryFn: ({ signal }) => source.secrets(signal),
    enabled: allowed,
    retry: false,
  });

  if (!allowed) return <ErrorScreen kind="forbidden" />;
  // the blocking screens are for a service that was never read; once there is data, a failed refresh keeps the form (and its draft) and says so
  if (service.data === undefined && service.isError && isApiError(service.error, 'forbidden')) return <ErrorScreen kind="forbidden" />;
  if (service.data === undefined && service.isError && isApiError(service.error, 'not_found')) return <ErrorScreen kind="notFound" />;
  if (service.data === undefined && service.isError) return <ErrorScreen kind="server" headingLevel={2} onRetry={() => { void service.refetch(); }} />;
  if (service.data === undefined) return <p role="status" className="chk-quiet chk-page">{t('loading')}</p>;

  // Q-51 item 6: a member limited to some environments may change a service only when ALL its environments are theirs
  const own = new Set((company?.environments ?? []).map((e) => e.id));
  const inScope = company?.unrestrictedScope === true || (service.data.envs.length > 0 && service.data.envs.every((e) => own.has(e.envId)));
  if (!inScope) return <ErrorScreen kind="forbidden" />;

  const secretsState: SecretsState = {
    status: secrets.isPending ? 'loading' : secrets.isError ? (isApiError(secrets.error, 'forbidden') ? 'forbidden' : 'error') : 'ready',
    list: secrets.data ?? [],
    retry: () => { void secrets.refetch(); },
  };
  const agentsState: AgentsState = { status: agents.isPending ? 'loading' : agents.isError ? 'error' : 'ready', list: agents.data ?? [] };
  return <CheckForm source={source} serviceId={serviceId} service={service.data} stale={service.isError} secrets={secretsState} agents={agentsState} now={now} />;
}

interface FormProps {
  readonly source: CheckFormSource;
  readonly serviceId: string;
  readonly service: Awaited<ReturnType<CheckFormSource['service']>>;
  readonly secrets: SecretsState;
  readonly agents: AgentsState;
  readonly now: () => number;
  /** The last refresh of the service failed; the data on screen is the last good one. */
  readonly stale: boolean;
}

function CheckForm({ source, serviceId, service, secrets, agents, now, stale }: FormProps) {
  const t = messages.useT();
  const { company } = useSession();
  const navigate = useNavigate();
  const client = useQueryClient();
  const action = useActionKey();
  const formRef = useRef<HTMLFormElement>(null);
  const idCounter = useRef(0);
  const testAbort = useRef<AbortController | null>(null);
  const timezone = company?.timezone ?? 'UTC';
  const orgId = company?.id ?? '';
  const [nowMs] = useState(() => now());
  const ctx = useMemo(() => ({ nowMs, timezone }), [nowMs, timezone]);

  const envs = useMemo<readonly EnvOption[]>(() => {
    const names = new Map((company?.environments ?? []).map((e) => [e.id, e.name]));
    return service.envs.filter((e) => e.enabled).map((e) => ({ id: e.envId, name: names.get(e.envId) ?? e.label ?? t('envUnknown') }));
  }, [service, company, t]);

  const [draft, setDraft] = useState<Draft>(() => newDraft('http', service, { timezone }, ['fra', 'hel']));
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [attempted, setAttempted] = useState(0);
  const [testEnvPick, setTestEnvPick] = useState('');
  const [testFromPick, setTestFromPick] = useState('');
  const [testState, setTestState] = useState<TestState>({ phase: 'idle' });
  const [done, setDone] = useState<Done | null>(null);
  const [saveProblem, setSaveProblem] = useState<MessageKey | null>(null);
  // fields the SERVER blamed (cleared by any edit)
  const [serverErrors, setServerErrors] = useState<Errors>({});

  const testEnv = draft.envIds.includes(testEnvPick) ? testEnvPick : (draft.envIds[0] ?? '');
  const fromList = draft.runFrom;
  const testFrom = fromList.includes(testFromPick) ? testFromPick : (fromList[0] ?? '');
  const built = useMemo(() => build(draft, service, ctx), [draft, service, ctx]);
  const sig = signature(draft, testEnv, testFrom, service);
  const fresh = done !== null && done.sig === sig;
  const passed = fresh && done.outcome.ok;
  const heartbeat = draft.kind === 'heartbeat';

  const mark = (id: string): void => { setTouched((s) => (s.has(id) ? s : new Set(s).add(id))); };
  const shownErrors = useMemo<Errors>(() => {
    // `_form` is an error that no control can show: it is always visible
    const mine = attempted > 0 ? built.errors : Object.fromEntries(Object.entries(built.errors).filter(([k]) => touched.has(k) || k === '_form'));
    return { ...serverErrors, ...mine };
  }, [built.errors, touched, attempted, serverErrors]);

  const onValue = (id: string, v: string): void => {
    mark(id);
    setSaveProblem(null);
    setServerErrors({});
    setDraft((d) => ({ ...d, values: { ...d.values, [id]: v } }));
  };
  const onKind = (kind: CheckKind): void => {
    setSaveProblem(null);
    setServerErrors({});
    setTouched(new Set());
    setAttempted(0);
    setDraft((d) => {
      const next = newDraft(kind, service, { timezone }, d.runFrom);
      return { ...next, envIds: d.envIds, values: { ...next.values, interval: d.values['interval'] ?? '30', timeout: d.values['timeout'] ?? '5000', severity: d.values['severity'] ?? 'critical' } };
    });
  };

  const fromOptions = useMemo<readonly FromOption[]>(
    () =>
      fromList.map((f) => {
        const region = REGION_LABEL[f];
        if (region !== undefined) return { value: f, label: t(region) };
        const agent = agents.list.find((a) => `agent:${a.id}` === f);
        return { value: f, label: agent === undefined ? f : t('agentName', { name: agent.name }) };
      }),
    [fromList, agents.list, t],
  );

  // a test that is still running when the form is left is dropped
  useEffect(() => () => { testAbort.current?.abort(); }, []);

  const focusFirstInvalid = (): void => {
    window.setTimeout(() => { formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"], [data-invalid="true"]')?.focus(); }, 0);
  };

  /** The field the server names (when this screen has a control for it) gets the server's refusal. */
  const blame = (error: { readonly field: string | undefined }): void => {
    const field = fieldFromApi(draft, error.field);
    if (field !== null) setServerErrors({ [field]: { key: 'serverRefusedField' } });
  };

  const runTest = async (): Promise<void> => {
    setAttempted((n) => n + 1);
    const body = built.body === null ? null : testBody(built.body, testEnv, testFrom);
    if (body === null) {
      // invalid fields are shown at the fields; a valid form whose test body the contract refuses is a client error, never silence
      setTestState(built.body === null ? { phase: 'idle' } : { phase: 'failed', message: 'testErrorRejected' });
      focusFirstInvalid();
      return;
    }
    testAbort.current?.abort();
    const controller = new AbortController();
    testAbort.current = controller;
    const started = sig;
    setTestState({ phase: 'running' });
    try {
      const outcome = await source.test(body, controller.signal);
      if (controller.signal.aborted) return;
      setDone({ outcome, sig: started });
      setTestState({ phase: 'done', outcome, fresh: true });
    } catch (error) {
      if (isAbort(error) || controller.signal.aborted) return;
      setDone(null);
      let message: MessageKey = 'testErrorTransport';
      if (isApiError(error) && !outcomeUnknown(error)) {
        if (error.code === 'forbidden') message = 'testErrorForbidden';
        else if (error.status === 429) message = 'testErrorRateLimited';
        else if (error.status === 404) message = 'testErrorNotFound';
        else {
          message = 'testErrorRejected';
          blame(error);
        }
      }
      setTestState({ phase: 'failed', message });
      focusFirstInvalid();
    }
  };

  const save = useMutation({
    mutationFn: () => {
      if (built.body === null) throw new TypeError('checks: nothing valid to save');
      return source.create(serviceId, built.body, action.key());
    },
    onSuccess: async () => {
      action.settle();
      await client.invalidateQueries({ predicate: (q) => q.queryKey[0] === 'dozor' && q.queryKey[1] === orgId && (q.queryKey[3] === 'checks' || q.queryKey[3] === 'services') });
      void navigate({ to: `/services/${encodeURIComponent(serviceId)}` });
    },
    onError: async (error) => {
      action.settle(error);
      if (outcomeUnknown(error)) {
        // the check may be saved, so refresh what we know (the checks of the service and the service); the key stays for the retry
        setSaveProblem('saveErrorUnknown');
        await Promise.all([
          client.invalidateQueries({ predicate: (q) => q.queryKey[0] === 'dozor' && q.queryKey[1] === orgId && q.queryKey[3] === 'checks' }),
          client.invalidateQueries({ queryKey: serviceKey(orgId, serviceId) }),
        ]);
      } else if (isApiError(error, 'forbidden')) setSaveProblem('saveErrorForbidden');
      else {
        setSaveProblem('saveErrorRejected');
        if (isApiError(error)) blame(error);
        focusFirstInvalid();
      }
    },
  });

  const onSave = (): void => {
    if (!passed || save.isPending) return;
    setSaveProblem(null);
    save.mutate();
  };

  const baseUrl = service.envs.find((e) => e.envId === testEnv)?.baseUrl ?? null;
  const method = draft.values['method'] ?? 'GET';
  const preview = draft.kind === 'http' && baseUrl !== null ? t('testPreview', { method, url: `${baseUrl.replace(/\/+$/, '')}${(draft.values['path'] ?? '').trim()}` }) : null;
  const noAddress = draft.kind === 'http' && testEnv !== '' && baseUrl === null;
  const invalid = built.body === null;
  const panelState: TestState = testState.phase === 'done' && done !== null ? { phase: 'done', outcome: done.outcome, fresh } : testState.phase === 'done' ? { phase: 'idle' } : testState;
  const saveHint = passed ? null : invalid && attempted > 0 ? t('saveBlockedInvalid') : t('saveBlocked');
  const unknownOutcome = saveProblem === 'saveErrorUnknown';
  const spec = SPECS[draft.kind];

  return (
    <div className="chk-page">
      <nav className="chk-crumbs" aria-label={t('title')}>
        <Link to={`/services/${encodeURIComponent(serviceId)}`} className="chk-back">
          <ArrowLeft size={16} aria-hidden="true" />
          <span>{t('crumbService', { name: service.name })}</span>
        </Link>
      </nav>
      <div className="chk-head">
        <h1 className="chk-title">{t('heading')}</h1>
        <span className="chk-sub">{t('headingFor', { name: service.name })}</span>
      </div>

      {stale && <p className="chk-warn" role="status">{t('serviceStale')}</p>}
      {envs.length === 0 ? (
        <p className="chk-quiet" role="note">{t('noEnvs')}</p>
      ) : (
        <div className="chk-layout">
          <form
            ref={formRef}
            className="chk-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              onSave();
            }}
          >
            <fieldset className="chk-kinds">
              <legend>{t('kindsLabel')}</legend>
              <div className="chk-kind-grid">
                {CHECK_KINDS.map((k) => {
                  const Icon = KIND_ICON[k];
                  return (
                    <label key={k} className="chk-kind">
                      <input type="radio" name="kind" value={k} checked={draft.kind === k} onChange={() => { onKind(k); }} />
                      <Icon size={18} aria-hidden={true} />
                      <span>{t(KIND_LABEL[k])}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
            {spec.agentHint === true && <p className="chk-quiet" role="note">{t('agentHint')}</p>}

            {draft.kind === 'http' ? (
              <HttpFields
                values={draft.values}
                headers={draft.headers}
                errors={shownErrors}
                secrets={secrets}
                onValue={onValue}
                onHeaders={(rows) => { mark('headers'); setServerErrors({}); setDraft((d) => ({ ...d, headers: rows })); }}
                newId={() => { idCounter.current += 1; return `h${String(idCounter.current)}`; }}
              />
            ) : (
              <KindFields fields={spec.fields} values={draft.values} errors={shownErrors} secrets={secrets} onChange={onValue} />
            )}

            <CommonFields
              values={draft.values}
              errors={shownErrors}
              heartbeat={heartbeat}
              runFrom={draft.runFrom}
              envIds={draft.envIds}
              envs={envs}
              agents={agents}
              onValue={onValue}
              onRunFrom={(next) => { mark('runFrom'); setServerErrors({}); setDraft((d) => ({ ...d, runFrom: next })); }}
              onEnvIds={(next) => {
                mark('envIds');
                setServerErrors({});
                // an agent that serves none of the chosen environments is no longer offered, so it is no longer chosen
                const serving = (id: string): boolean => !id.startsWith('agent:') || agents.status !== 'ready' || agents.list.some((a) => `agent:${a.id}` === id && a.envIds.some((e) => next.includes(e)));
                setDraft((d) => ({ ...d, envIds: next, runFrom: d.runFrom.filter(serving) }));
              }}
            />
            {shownErrors['_form'] !== undefined && <p className="chk-failure" role="alert">{t(shownErrors['_form'].key)}</p>}
          </form>

          <TestPanel
            state={panelState}
            envs={envs.filter((e) => draft.envIds.includes(e.id))}
            env={testEnv}
            onEnv={setTestEnvPick}
            froms={fromOptions}
            from={testFrom}
            onFrom={setTestFromPick}
            heartbeat={heartbeat}
            preview={preview}
            noAddress={noAddress}
            invalid={invalid && attempted > 0}
            canSave={passed && !invalid && !save.isPending}
            saving={save.isPending}
            saveHint={saveHint}
            onRun={() => { void runTest(); }}
            onSave={onSave}
            onCancel={() => { void navigate({ to: `/services/${encodeURIComponent(serviceId)}` }); }}
            notice={saveProblem === null ? null : <span className={unknownOutcome ? 'chk-warn' : 'chk-failure'}>{t(saveProblem)}</span>}
          />
        </div>
      )}
    </div>
  );
}

/** In `vite --mode demo` (development only) the screen runs on the fake source: there is no server yet. */
function useDemoSource(): CheckFormSource | null {
  const demo = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [source, setSource] = useState<CheckFormSource | null>(null);
  useEffect(() => {
    if (!demo) return;
    void import('./fake').then((m) => { setSource(m.createFakeCheckFormSource()); });
  }, [demo]);
  return source;
}

export default function CheckFormPage() {
  const api = useApi();
  const http = useMemo(() => createHttpCheckFormSource(api), [api]);
  const demo = useDemoSource();
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const params: unknown = useParams({ strict: false });
  const serviceId = typeof params === 'object' && params !== null && 'serviceId' in params && typeof params.serviceId === 'string' ? params.serviceId : undefined;
  if (serviceId === undefined || (demoMode && demo === null)) return null;
  return <CheckFormView source={demo ?? http} serviceId={serviceId} />;
}
