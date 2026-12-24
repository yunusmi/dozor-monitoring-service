import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { Link, useNavigate, useParams, useRouterState } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/ssr/MagnifyingGlass';
import { Trash } from '@phosphor-icons/react/dist/ssr/Trash';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ErrorScreen, hasRole, isAbort, isApiError, queryKey, useActionKey, useApi, useSession } from '../../app/public';
import { DeleteCheckDialog } from '../services/DeleteDialogs';
import { leaveNotice } from '../services/notice';
import { isTerraform, TerraformNote, useTerraformGuard } from '../services/Terraform';
import { HISTORY_RESOURCE, isForbidden } from '../services/useServices';
import { daysFromTest, levelOfDays, thresholdsOf } from './cert';
import { CertPanel } from './CertInfo';
import { CommonFields, type AgentsState, type EnvOption } from './CommonFields';
import { CHECK_KINDS, CLOUD_REGIONS, isKnownKind, type CheckKind, type StoredCheck, type TestOutcome } from './contract';
import { KindFields, type SecretsState } from './Fields';
import { HttpFields } from './HttpFields';
import { KIND_ICON, KIND_LABEL, REGION_LABEL } from './kinds';
import { messages } from './messages';
import {
  build,
  draftFromCheck,
  draftSignature,
  fieldFromApi,
  isAgentLocation,
  newDraft,
  probeSignature,
  signature,
  SPECS,
  testBody,
  testRefusal,
  updateBody,
  type Draft,
  type Errors,
  type MessageKey,
  type Problem,
} from './model';
import { ENGINE_AGENTS_IN_QUORUM, formMinLocations, quorumShortfall, quorumWarning } from './quorum';
import { createHttpCheckFormSource, type CheckFormSource } from './source';
import { TestPanel, type FromOption, type TestState } from './TestPanel';
import './checks.css';

const serviceKey = (orgId: string, serviceId: string): readonly unknown[] => queryKey({ orgId, envId: null }, 'services', 'check-form', serviceId);
const checkKey = (orgId: string, checkId: string): readonly unknown[] => queryKey({ orgId, envId: null }, 'checks', 'one', checkId);
/** The mutation key of the save of a new check: `/checks/new` keeps its service picker still while exactly this save runs (T-454). */
export const CREATE_CHECK_MUTATION = ['checks', 'create'] as const;

/**
 * Is the outcome of an unsafe request unknown? The same rule as the Idempotency-Key of the app layer (`keyIsSettled`, not exported through
 * app/public): 5xx, 408, `idempotency_in_progress`, `mayHaveBeenApplied` (an unreadable 2xx carries it) and any failure that
 * is not an API answer (network, timeout) are unknown. Only a definite 4xx answer is a refusal, an unreadable 4xx included.
 */
export function outcomeUnknown(error: unknown): boolean {
  if (!isApiError(error)) return true;
  return error.status >= 500 || error.status === 408 || error.code === 'idempotency_in_progress' || error.mayHaveBeenApplied;
}

/** A refusal (4xx) is final; only a flaky network or a 5xx is worth one more try of a read. */
const retryRead = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

/** A new check of a service, or a saved check (`GET /checks/{id}`, saved with `PATCH /checks/{id}`). */
export type FormMode = { readonly kind: 'create' } | { readonly kind: 'edit'; readonly checkId: string };

export interface CheckFormProps {
  readonly source: CheckFormSource;
  readonly serviceId: string;
  /** Default: a new check. */
  readonly mode?: FormMode;
  /** Where Cancel and a successful save lead (default: the service). */
  readonly backTo?: string;
  /** The clock (tests inject it): the schedule of a heartbeat is judged against it. */
  readonly now?: () => number;
  /**
   * The form sits in the frame of its caller (T-390: `/checks/new`, whose own crumbs, heading and service picker stand above it): no
   * crumbs and no heading of its own. Default: the form is the whole screen.
   */
  readonly embedded?: boolean;
}

/**
 * A test answer, the settings it was run with, whether it ran through an agent (its `error` codes then have their own texts) and the
 * kind it ran as (the text of a denial depends on it, T-426).
 */
type Done = { readonly outcome: TestOutcome; readonly sig: string; readonly agent: boolean; readonly kind: CheckKind };

const CREATE: FormMode = { kind: 'create' };

/** S4 / G1 / K1: a new or a saved check of a service. A new check is saved only after a successful test of exactly these settings. */
export function CheckFormView({ source, serviceId, mode = CREATE, backTo, now = Date.now, embedded = false }: CheckFormProps) {
  const t = messages.useT();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const scope = { orgId, envId: null } as const;
  const allowed = hasRole(company?.role, 'engineer');
  const editId = mode.kind === 'edit' ? mode.checkId : null;
  const back = backTo ?? `/services/${encodeURIComponent(serviceId)}`;
  // a reload after a conflict starts the form again from what is saved now
  const [generation, setGeneration] = useState(0);

  const service = useQuery({
    queryKey: serviceKey(orgId, serviceId),
    queryFn: ({ signal }) => source.service(serviceId, signal),
    enabled: allowed,
    retry: retryRead,
  });
  const saved = useQuery({
    queryKey: checkKey(orgId, editId ?? ''),
    queryFn: ({ signal }) => source.check(editId ?? '', signal),
    enabled: allowed && editId !== null,
    retry: retryRead,
    // the draft is made once from the check; a refresh in the background must not look like a newer version under the person's hands
    refetchOnWindowFocus: false,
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
  if (service.data === undefined && service.isError && isForbidden(service.error)) return <ErrorScreen kind="forbidden" />;
  if (service.data === undefined && service.isError && isApiError(service.error, 'not_found')) return <ErrorScreen kind="notFound" />;
  if (service.data === undefined && service.isError) return <ErrorScreen kind="server" headingLevel={2} onRetry={() => { void service.refetch(); }} />;

  let check: StoredCheck | null = null;
  if (editId !== null) {
    if (saved.data === undefined && saved.isError && isForbidden(saved.error)) return <ErrorScreen kind="forbidden" />;
    if (saved.data === undefined && saved.isError && isApiError(saved.error, 'not_found')) return <CheckGone back={back} />;
    if (saved.data === undefined && saved.isError) return <ErrorScreen kind="server" headingLevel={2} onRetry={() => { void saved.refetch(); }} />;
    if (saved.data === undefined) return <p role="status" className="chk-quiet chk-page">{t('loadingCheck')}</p>;
    // a check of another service under this address is not this check (fails closed)
    if (saved.data.serviceId !== serviceId) return <CheckGone back={back} />;
    check = saved.data;
  }
  if (service.data === undefined) return <p role="status" className="chk-quiet chk-page">{t('loading')}</p>;

  // Q-51 item 6: a member limited to some environments may change a service only when ALL its environments are theirs
  const own = new Set((company?.environments ?? []).map((e) => e.id));
  const inScope = company?.unrestrictedScope === true || (service.data.envs.length > 0 && service.data.envs.every((e) => own.has(e.envId)));
  if (!inScope) return <ErrorScreen kind="forbidden" />;

  if (check !== null && !isKnownKind(check.kind)) {
    return (
      <div className="chk-page">
        <h1 className="chk-title">{t('headingEdit')}</h1>
        <EmptyState icon={<MagnifyingGlass size={30} />} titleLevel={2} title={t('unknownKindTitle')} description={t('unknownKindText', { kind: check.kind })} action={<Link to={back}>{t('backLink')}</Link>} />
      </div>
    );
  }

  const secretsState: SecretsState = {
    status: secrets.isPending ? 'loading' : secrets.isError ? (isForbidden(secrets.error) ? 'forbidden' : 'error') : 'ready',
    list: secrets.data ?? [],
    retry: () => { void secrets.refetch(); },
  };
  const agentsState: AgentsState = { status: agents.isPending ? 'loading' : agents.isError ? 'error' : 'ready', list: agents.data ?? [] };
  const reload = async (): Promise<void> => {
    const fresh = await saved.refetch();
    if (fresh.data !== undefined) setGeneration((g) => g + 1);
  };
  return (
    <CheckForm
      key={`${check?.id ?? 'new'}:${String(generation)}`}
      source={source}
      serviceId={serviceId}
      service={service.data}
      check={check}
      back={back}
      stale={service.isError}
      secrets={secretsState}
      agents={agentsState}
      now={now}
      embedded={embedded}
      onReload={() => { void reload(); }}
    />
  );
}

/** A saved check that is not there any more (deleted, or never of this service). */
function CheckGone({ back }: { back: string }) {
  const t = messages.useT();
  return (
    <div className="chk-page">
      <h1 className="chk-title">{t('headingEdit')}</h1>
      <EmptyState icon={<span className="chk-code">404</span>} titleLevel={2} title={t('checkGoneTitle')} description={t('checkGoneText')} action={<Link to={back}>{t('backLink')}</Link>} />
    </div>
  );
}

interface FormProps {
  readonly source: CheckFormSource;
  readonly serviceId: string;
  readonly service: Awaited<ReturnType<CheckFormSource['service']>>;
  /** The saved check being edited; null for a new one. Its kind is a known one (checked by the caller). */
  readonly check: StoredCheck | null;
  readonly back: string;
  readonly secrets: SecretsState;
  readonly agents: AgentsState;
  readonly now: () => number;
  /** The last refresh of the service failed; the data on screen is the last good one. */
  readonly stale: boolean;
  /** No crumbs and no heading: the caller's frame has them (CheckFormProps). */
  readonly embedded: boolean;
  readonly onReload: () => void;
}

/** The host of a saved SSL check as K4 writes it: the bare host on 443, `host:port` otherwise (data, never translated). */
export function sslTarget(config: Readonly<Record<string, unknown>>): string {
  const host = typeof config['host'] === 'string' ? config['host'] : '';
  const port = config['port'];
  return typeof port === 'number' && port !== 443 ? `${host}:${String(port)}` : host;
}

/** What the person knows a saved check by: method and path of an HTTP check, else its kind (the path is data, never translated). */
export function checkName(check: StoredCheck, t: ReturnType<typeof messages.useT>): string {
  const method = check.config['method'];
  const path = check.config['path'];
  if (check.kind === 'http' && typeof method === 'string' && typeof path === 'string') return `${method} ${path}`;
  return isKnownKind(check.kind) ? t(KIND_LABEL[check.kind]) : check.kind;
}

function firstDraft(check: StoredCheck | null, service: FormProps['service'], timezone: string): Draft {
  if (check !== null && isKnownKind(check.kind)) return draftFromCheck(check, check.kind, service, { timezone });
  return newDraft('http', service, { timezone }, ['fra', 'hel']);
}

function CheckForm({ source, serviceId, service, check, back, secrets, agents, now, stale, embedded, onReload }: FormProps) {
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
  const editing = check !== null;
  // Q-124 (T-402): a saved check of a Terraform service is saved only after the person agrees that the next apply may overwrite it.
  // A new check is not asked: it is not in the configuration, so no apply writes over it (the note says it stays out of it).
  const managed = isTerraform(service.managedBy);
  const terraform = useTerraformGuard(managed && editing);

  const envs = useMemo<readonly EnvOption[]>(() => {
    const names = new Map((company?.environments ?? []).map((e) => [e.id, e.name]));
    return service.envs.filter((e) => e.enabled).map((e) => ({ id: e.envId, name: names.get(e.envId) ?? e.label ?? t('envUnknown') }));
  }, [service, company, t]);

  const [initial] = useState<Draft>(() => firstDraft(check, service, timezone));
  const [initialProbe] = useState(() => probeSignature(initial));
  const [initialAll] = useState(() => draftSignature(initial));
  const [draft, setDraft] = useState<Draft>(initial);
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [attempted, setAttempted] = useState(0);
  const [testEnvPick, setTestEnvPick] = useState('');
  const [testFromPick, setTestFromPick] = useState('');
  const [testState, setTestState] = useState<TestState>({ phase: 'idle' });
  const [done, setDone] = useState<Done | null>(null);
  const [saveProblem, setSaveProblem] = useState<MessageKey | null>(null);
  // the check was deleted while the form was open: nothing can be saved any more
  const [gone, setGone] = useState(false);
  // T-389: the confirmation of deleting this saved check is open
  const [deleting, setDeleting] = useState(false);
  // fields the SERVER blamed (cleared by any edit)
  const [serverErrors, setServerErrors] = useState<Errors>({});

  // the test runs in an environment the form shows (a saved list may hold one that is switched off)
  const testEnvs = envs.filter((e) => draft.envIds.includes(e.id));
  // a saved environment the service has switched off (or no longer has) stays visible in the form, so it is never kept or dropped unseen
  const formEnvs = useMemo<readonly EnvOption[]>(() => {
    const names = new Map((company?.environments ?? []).map((e) => [e.id, e.name]));
    const shown = new Set(envs.map((e) => e.id));
    const extra = initial.envIds.filter((id) => !shown.has(id)).map((id) => ({ id, name: t('envUnlisted', { name: names.get(id) ?? t('envUnknown') }) }));
    return [...envs, ...extra];
  }, [envs, initial, company, t]);
  const testEnv = testEnvs.some((e) => e.id === testEnvPick) ? testEnvPick : (testEnvs[0]?.id ?? '');
  const fromList = draft.runFrom;
  // a test runs from the cloud or through an agent (T-410); a cloud location of the check is the default one, since it needs no agent
  // online, and the person picks an agent in "From"; the first one in CLOUD_REGIONS order, not in the order of ticking, so unticking and
  // ticking a location again keeps the default (and the test run that was done from it)
  const testFrom = fromList.includes(testFromPick) ? testFromPick : (CLOUD_REGIONS.find((r) => fromList.includes(r)) ?? fromList[0] ?? '');
  const built = useMemo(() => build(draft, service, ctx), [draft, service, ctx]);
  const sig = signature(draft, testEnv, testFrom, service);
  const baseUrl = service.envs.find((e) => e.envId === testEnv)?.baseUrl ?? null;
  const noAddress = draft.kind === 'http' && testEnv !== '' && baseUrl === null;
  const fresh = done !== null && done.sig === sig;
  const passed = fresh && done.outcome.ok;
  const heartbeat = draft.kind === 'heartbeat';
  // a saved check: nothing to save until something changed; how loud and how often may change without a new test
  const unchanged = editing && draftSignature(draft) === initialAll;
  const probeKept = editing && probeSignature(draft) === initialProbe;
  // what a save of a saved check would send (null: a new check, or nothing valid yet)
  const plan = useMemo(() => (check === null || built.body === null ? null : updateBody(built.body, check, draft.envIds)), [check, built.body, draft.envIds]);
  const foreign = plan?.kind === 'foreign';
  const mayStore = !gone && !unchanged && !foreign && (passed || probeKept);
  // T-423 (Q-20): the quorum of the check as it is (or will be once saved) can never be met: said under its locations
  const shortfall = quorumShortfall(draft.kind, draft.runFrom, formMinLocations(check, plan, unchanged), ENGINE_AGENTS_IN_QUORUM);
  const quorum = shortfall === null ? null : quorumWarning(shortfall);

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
    if (editing) return;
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
    const body = built.body === null ? null : testBody(built.body, serviceId, testEnv, testFrom);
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
    // a heartbeat sends no location: it never runs on an agent
    const viaAgent = draft.kind !== 'heartbeat' && isAgentLocation(testFrom);
    const testedKind = draft.kind;
    setTestState({ phase: 'running' });
    try {
      const outcome = await source.test(body, controller.signal);
      if (controller.signal.aborted) return;
      setDone({ outcome, sig: started, agent: viaAgent, kind: testedKind });
      setTestState({ phase: 'done', outcome, fresh: true, agent: viaAgent, kind: testedKind });
    } catch (error) {
      if (isAbort(error) || controller.signal.aborted) return;
      setDone(null);
      let problem: Problem = { key: 'testErrorTransport' };
      if (isApiError(error) && !outcomeUnknown(error)) {
        if (isForbidden(error)) problem = { key: 'testErrorForbidden' };
        else if (error.status === 429) problem = { key: 'testErrorRateLimited' };
        else if (error.status === 404) problem = { key: 'testErrorNotFound' };
        else {
          // T-419: a refusal of the run (an agent of another company or another environment, a secret with no value there) is said
          // in the panel and at the field it is about
          const refusal = testRefusal(draft, error, { from: testFrom, envName: testEnvs.find((e) => e.id === testEnv)?.name ?? t('envUnknown'), noAddress });
          problem = refusal.message;
          if (refusal.field !== null) setServerErrors({ [refusal.field.id]: refusal.field.problem });
        }
      }
      setTestState({ phase: 'failed', message: problem.key, ...(problem.params === undefined ? {} : { params: problem.params }) });
      focusFirstInvalid();
    }
  };

  // the lists, and the history of the service (K6), whose timeline shows a check created, changed or deleted
  const refreshLists = (): Promise<void> =>
    client.invalidateQueries({ predicate: (q) => q.queryKey[0] === 'dozor' && q.queryKey[1] === orgId && (q.queryKey[3] === 'checks' || q.queryKey[3] === 'services' || q.queryKey[3] === HISTORY_RESOURCE) });

  const create = useMutation({
    mutationKey: CREATE_CHECK_MUTATION,
    mutationFn: () => {
      if (built.body === null) throw new TypeError('checks: nothing valid to save');
      return source.create(serviceId, built.body, action.key());
    },
    onSuccess: async () => {
      action.settle();
      await refreshLists();
      void navigate({ to: back });
    },
    onError: (error) => {
      action.settle(error);
      if (outcomeUnknown(error)) {
        // the check may be saved, so refresh what we know (the checks of the service and the service); the key stays for the retry.
        // Not awaited (T-455, as T-442): the save and the service picker of /checks/new stay usable while the lists are read again
        setSaveProblem('saveErrorUnknown');
        void Promise.all([
          client.invalidateQueries({ predicate: (q) => q.queryKey[0] === 'dozor' && q.queryKey[1] === orgId && (q.queryKey[3] === 'checks' || q.queryKey[3] === HISTORY_RESOURCE) }),
          client.invalidateQueries({ queryKey: serviceKey(orgId, serviceId) }),
        ]);
      } else if (isForbidden(error)) setSaveProblem('saveErrorForbidden');
      else {
        setSaveProblem('saveErrorRejected');
        if (isApiError(error)) blame(error);
        focusFirstInvalid();
      }
    },
  });

  const update = useMutation({
    mutationFn: (body: Readonly<Record<string, unknown>>) => source.update(check?.id ?? '', body),
    onSuccess: async () => {
      await refreshLists();
      void navigate({ to: back });
    },
    onError: (error) => {
      if (outcomeUnknown(error)) {
        // PATCH is idempotent: sending the same body again is safe; the lists may already show the change (not awaited: the form stays
        // usable during the re-read, T-455)
        setSaveProblem('saveErrorUnknownEdit');
        void refreshLists();
      } else if (isApiError(error, 'not_found')) {
        setGone(true);
        setSaveProblem('saveErrorGone');
      } else if (isApiError(error, 'conflict')) setSaveProblem('saveErrorConflict');
      else if (isForbidden(error)) setSaveProblem('saveErrorForbiddenEdit');
      else {
        setSaveProblem('saveErrorRejectedEdit');
        if (isApiError(error)) blame(error);
        focusFirstInvalid();
      }
    },
  });
  const saving = create.isPending || update.isPending;

  /** Deleted (or gone already): back where the form came from, which says so in its status line. */
  const onDeleted = (notice: string): void => {
    setDeleting(false);
    const id = check?.id ?? '';
    leaveNotice(orgId, back === ALL_CHECKS_PATH ? { kind: 'checks' } : { kind: 'service', id: serviceId }, notice);
    // the form leaves first: reading the deleted check again under it would show "no such check" for a moment
    void navigate({ to: back }).then(async () => {
      client.removeQueries({ queryKey: checkKey(orgId, id) });
      await refreshLists();
    });
  };

  const onSave = (): void => {
    if (saving) return;
    if (check === null) {
      if (!passed) return;
      setSaveProblem(null);
      create.mutate();
      return;
    }
    if (!mayStore || plan === null) return;
    if (plan.kind !== 'send') {
      // a valid form whose change the contract would refuse is a client error: nothing is sent, and it is said
      setSaveProblem('saveErrorRejectedEdit');
      return;
    }
    const body = plan.body;
    terraform.guard(() => {
      setSaveProblem(null);
      update.mutate(body);
    });
  };

  const method = draft.values['method'] ?? 'GET';
  const preview = draft.kind === 'http' && baseUrl !== null ? t('testPreview', { method, url: `${baseUrl.replace(/\/+$/, '')}${(draft.values['path'] ?? '').trim()}` }) : null;
  const invalid = built.body === null;
  // K4 of a test run: the days left come only inside an assertion name of the API (cert.ts); the level by the thresholds being edited
  const testDays = draft.kind === 'ssl' && done !== null ? daysFromTest(done.outcome.assertions) : null;
  const certDays = testDays === null ? null : { days: testDays, level: levelOfDays(testDays, built.body === null ? null : thresholdsOf(built.body.config)) };
  const panelState: TestState = testState.phase === 'done' && done !== null ? { phase: 'done', outcome: done.outcome, fresh, agent: done.agent, kind: done.kind } : testState.phase === 'done' ? { phase: 'idle' } : testState;
  let saveHint: string | null;
  if (editing) {
    if (gone) saveHint = null;
    else if (invalid && attempted > 0) saveHint = t('saveBlockedInvalid');
    else if (unchanged) saveHint = t('saveNothingChanged');
    else if (foreign) saveHint = t('saveBlockedForeign');
    else saveHint = mayStore ? null : t('saveBlockedEdit');
  } else saveHint = passed ? null : invalid && attempted > 0 ? t('saveBlockedInvalid') : t('saveBlocked');
  const quietProblem = saveProblem === 'saveErrorUnknown' || saveProblem === 'saveErrorUnknownEdit';
  const spec = SPECS[draft.kind];
  const KindIcon = KIND_ICON[draft.kind];
  const notice =
    saveProblem === null ? null : (
      <span className="chk-inline">
        <span className={quietProblem ? 'chk-warn' : 'chk-failure'}>{t(saveProblem)}</span>
        {saveProblem === 'saveErrorConflict' && <Button variant="ghost" onClick={onReload}>{t('reloadCheck')}</Button>}
        {saveProblem === 'saveErrorGone' && <Link to={back}>{t('backLink')}</Link>}
      </span>
    );

  return (
    <div className="chk-page">
      {!embedded && (
        <>
          <nav className="chk-crumbs" aria-label={t(editing ? 'titleEdit' : 'title')}>
            <Link to={back} className="chk-back">
              <ArrowLeft size={16} aria-hidden="true" />
              <span>{back.startsWith('/services/') ? t('crumbService', { name: service.name }) : t('crumbAll')}</span>
            </Link>
          </nav>
          <div className="chk-head">
            <h1 className="chk-title">{t(editing ? 'headingEdit' : 'heading')}</h1>
            <span className="chk-sub">{t('headingFor', { name: service.name })}</span>
            {/* T-389: not in the mockups (S4 shows a new check); the same rights as editing (the route and the scope check above) */}
            {check !== null && !gone && (
              <Button variant="secondary" className="chk-delete" icon={<Trash size={16} aria-hidden="true" />} disabled={saving} onClick={() => { setDeleting(true); }}>
                {t('deleteCheck')}
              </Button>
            )}
          </div>
        </>
      )}
      {check !== null && deleting && (
        <DeleteCheckDialog name={checkName(check, t)} managedBy={service.managedBy} remove={() => source.remove(check.id)} onClose={() => { setDeleting(false); }} onDone={onDeleted} />
      )}

      {terraform.dialog}

      {managed && <TerraformNote subject={editing ? 'check' : 'newCheck'} className="chk-quiet" />}
      {stale && <p className="chk-warn" role="status">{t('serviceStale')}</p>}
      {check !== null && check.kind === 'ssl' && (
        <CertPanel
          source={source}
          checkId={check.id}
          target={sslTarget(check.config)}
          envs={check.envIds === null ? envs : envs.filter((e) => check.envIds?.includes(e.id) === true)}
          runFrom={check.runFrom}
          thresholds={thresholdsOf(check.config)}
        />
      )}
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
            {editing ? (
              <div className="chk-kind-fixed">
                <span className="chk-kicker">{t('kindsLabel')}</span>
                <span className="chk-kind-fixed-value">
                  <KindIcon size={18} aria-hidden={true} />
                  <span>{t(KIND_LABEL[draft.kind])}</span>
                </span>
                <span className="chk-quiet">{t('kindFixed')}</span>
              </div>
            ) : (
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
            )}
            {spec.agentHint === true && <p className="chk-quiet" role="note">{t('agentHint')}</p>}

            {draft.kind === 'http' ? (
              <HttpFields
                values={draft.values}
                headers={draft.headers}
                errors={shownErrors}
                secrets={secrets}
                onValue={onValue}
                onHeaders={(rows) => { mark('headers'); setServerErrors({}); setSaveProblem(null); setDraft((d) => ({ ...d, headers: rows })); }}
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
              quorum={quorum}
              envIds={draft.envIds}
              envs={formEnvs}
              agents={agents}
              onValue={onValue}
              onRunFrom={(next) => { mark('runFrom'); setServerErrors({}); setSaveProblem(null); setDraft((d) => ({ ...d, runFrom: next })); }}
              onEnvIds={(next) => {
                mark('envIds');
                setServerErrors({});
                setSaveProblem(null);
                // a listed agent that serves none of the chosen environments is no longer offered, so it is no longer chosen; a location
                // the client does not know (an agent missing from the list) stays: only an explicit untick of its box removes it
                const serving = (id: string): boolean => {
                  if (!id.startsWith('agent:') || agents.status !== 'ready') return true;
                  const agent = agents.list.find((a) => `agent:${a.id}` === id);
                  return agent === undefined || agent.envIds.some((e) => next.includes(e));
                };
                setDraft((d) => ({ ...d, envIds: next, runFrom: d.runFrom.filter(serving) }));
              }}
            />
            {shownErrors['_form'] !== undefined && <p className="chk-failure" role="alert">{t(shownErrors['_form'].key)}</p>}
          </form>

          <TestPanel
            state={panelState}
            envs={testEnvs}
            env={testEnv}
            onEnv={setTestEnvPick}
            froms={fromOptions}
            from={testFrom}
            onFrom={setTestFromPick}
            heartbeat={heartbeat}
            preview={preview}
            noAddress={noAddress}
            invalid={invalid && attempted > 0}
            idleText={editing ? t('testIdleEdit') : t('testIdle')}
            canSave={editing ? mayStore && !invalid && !saving : passed && !invalid && !saving}
            saving={saving}
            saveHint={saveHint}
            saveLabel={editing ? t('saveEdit') : t('save')}
            onRun={() => { void runTest(); }}
            onSave={onSave}
            onCancel={() => { void navigate({ to: back }); }}
            notice={notice}
            certDays={certDays}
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

function stringParam(params: unknown, name: string): string | undefined {
  if (typeof params !== 'object' || params === null || !(name in params)) return undefined;
  const value: unknown = Reflect.get(params, name);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** `?from=all`: the form was opened from G1 and goes back there; anything else goes back to the service. */
export const ALL_CHECKS_PATH = '/settings/checks';
/** The overview A1: `/checks/new` without `?from=all` goes back there (its wide-layout button "Проверка" links to it, T-390). */
export const OVERVIEW_PATH = '/';
export function fromAll(searchStr: string): boolean {
  // the router may write a string search value JSON-quoted
  const from = new URLSearchParams(searchStr).get('from');
  return from === 'all' || from === '"all"';
}
export function backPath(serviceId: string, searchStr: string): string {
  return fromAll(searchStr) ? ALL_CHECKS_PATH : `/services/${encodeURIComponent(serviceId)}`;
}

export default function CheckFormPage() {
  const api = useApi();
  const http = useMemo(() => createHttpCheckFormSource(api), [api]);
  const demo = useDemoSource();
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const params: unknown = useParams({ strict: false });
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });
  const serviceId = stringParam(params, 'serviceId');
  const checkId = stringParam(params, 'checkId');
  const mode = useMemo<FormMode>(() => (checkId === undefined ? CREATE : { kind: 'edit', checkId }), [checkId]);
  if (serviceId === undefined || (demoMode && demo === null)) return null;
  return <CheckFormView source={demo ?? http} serviceId={serviceId} mode={mode} backTo={backPath(serviceId, searchStr)} />;
}
