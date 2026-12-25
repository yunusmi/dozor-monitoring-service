import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Checkbox } from '@dozor/ui/checkbox';
import { CodeBlock } from '@dozor/ui/code-block';
import { Dialog } from '@dozor/ui/dialog';
import { EmptyState } from '@dozor/ui/empty-state';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { StatusDot } from '@dozor/ui/status-dot';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tabs } from '@dozor/ui/tabs';
import { Tag } from '@dozor/ui/tag';
import { Textarea } from '@dozor/ui/textarea';
import { Cpu } from '@phosphor-icons/react/dist/ssr/Cpu';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { storageRegions, ActionError, QueryState, listQueryTexts, useActionKey, useActor, useFormat, useSession, type ActionTexts } from '../../app/public';
import {
  DEFAULT_ALLOW_CIDRS,
  DISCOVERY_PRIVATE_RANGES,
  MAX_DISCOVERY_ADDRESSES,
  MAX_DISCOVERY_NETWORKS,
  formDiscoveryProblem,
  parseDiscoveryCidrs,
  type FormDiscoveryProblem,
} from './contract';
import { useAgents, useEnvironmentChoices, useNotRunning, useRefreshAgents } from './data';
import { DOCKER_TOKEN_STEP, HELM_TOKEN_STEP, dockerCommand, helmCommand, parseCidrs, MAX_CIDRS, type AgentRegion, type InstallInput } from './install';
import { messages, type AgentsT } from './messages';
import { canManageAgents, canViewAgents } from './rules';
import type { AgentRow, AgentsSource, NotRunningCheck } from './source';
import { useAgentsSource } from './useAgentsSource';
import './agents.css';

const NAME_MAX = 120;
const ENVS_SHOWN = 3;
/** Room for the most networks the contract takes, each with a separator (as O4). */
const MAX_DISCOVERY_TEXT = MAX_DISCOVERY_NETWORKS * 20;

/** At most three of the entries the person typed, each cut short: a pasted wall of text never fills the error (as O4). */
function listed(items: readonly string[]): string {
  const shown = items.slice(0, 3).map((s) => (s.length > 24 ? `${s.slice(0, 23)}…` : s));
  return items.length > 3 ? `${shown.join(', ')}, …` : shown.join(', ');
}

/** The error under the discovery networks: the reasons of the contract in the words of O4, then the networks outside the allowed ones (T-414). */
export function discoveryText(t: AgentsT, problem: FormDiscoveryProblem): string {
  switch (problem.kind) {
    case 'empty':
      return t('discoveryEmpty');
    case 'too_many':
      return t('discoveryTooMany', { count: MAX_DISCOVERY_NETWORKS });
    case 'invalid':
      return t('discoveryInvalid', { list: listed(problem.items) });
    case 'not_private':
      return t('discoveryPublic', { ranges: DISCOVERY_PRIVATE_RANGES.join(', '), list: listed(problem.items) });
    case 'too_large':
      return t('discoveryTooLarge', { addresses: problem.addresses, count: MAX_DISCOVERY_ADDRESSES });
    case 'allow_too_many':
      return t('discoveryAllowTooMany', { defaults: DEFAULT_ALLOW_CIDRS.join(', '), count: problem.max, outside: problem.outside });
    case 'not_allowed':
      return t('discoveryNotAllowed', { list: listed(problem.items) });
  }
}

function actionTexts(t: AgentsT, maybe?: string): ActionTexts {
  return { failed: t('actionFailed'), forbidden: t('actionForbidden'), maybe: maybe ?? t('maybeApplied') };
}

const REASONS = { agent_removed: 'reasonAgentRemoved', agent_offline: 'reasonAgentOffline', no_environments: 'reasonNoEnvironments', domain_revoked: 'reasonDomainRevoked' } as const;
export function reasonText(t: AgentsT, reason: string): string {
  return Object.hasOwn(REASONS, reason) ? t(REASONS[reason as keyof typeof REASONS]) : t('reasonUnknown');
}

/** Healthy is a grey dot, the accent is for a lost connection only; an unknown state is neither. */
function StatusCell({ agent }: { agent: AgentRow }) {
  const t = messages.useT();
  if (agent.status === 'online') return <span className="agents-status"><StatusDot status="healthy" label={t('statusOnline')} /><span className="dz-text-muted">{t('statusOnline')}</span></span>;
  if (agent.status === 'offline') return <span className="agents-status"><StatusDot status="problem" label={t('statusOffline')} /><span>{t('statusOffline')}</span></span>;
  return <span className="agents-status"><StatusDot status="unknown" label={t('statusUnknown')} /><span className="dz-text-muted">{t('statusUnknown')}</span></span>;
}

function EnvText({ ids }: { ids: readonly string[] }) {
  const t = messages.useT();
  const { company } = useSession();
  const names = new Map((company?.environments ?? []).map((e) => [e.id, e.name]));
  if (ids.length === 0) return <span className="dz-text-muted">{t('envNone')}</span>;
  const known = ids.flatMap((id) => { const n = names.get(id); return n === undefined ? [] : [n]; });
  const hidden = ids.length - known.length;
  const shown = known.slice(0, ENVS_SHOWN);
  const more = hidden + (known.length - shown.length);
  return <span className="agents-envs">{shown.join(', ')}{more > 0 && <span className="dz-text-muted">{shown.length === 0 ? '' : ' '}{t('envHidden', { count: more })}</span>}</span>;
}

function AgentRowView({ agent, canManage, onRemove }: { agent: AgentRow; canManage: boolean; onRemove: (a: AgentRow) => void }) {
  const t = messages.useT();
  const format = useFormat();
  return (
    <tr>
      <Td>
        <span className="agents-name">{agent.name}</span>
        <span className="agents-sub agents-mono dz-text-muted">{agent.version ?? t('versionUnknown')} · {agent.ip ?? t('noIp')}</span>
      </Td>
      <Td><EnvText ids={agent.env_ids} /></Td>
      <Td className="dz-text-muted">{agent.last_seen_at === null ? t('neverSeen') : format.relative(agent.last_seen_at)}</Td>
      <Td><StatusCell agent={agent} /></Td>
      {canManage && (
        <Td className="agents-actions">
          <Button variant="ghost" aria-label={t('removeFor', { name: agent.name })} onClick={() => { onRemove(agent); }}>{t('remove')}</Button>
        </Td>
      )}
    </tr>
  );
}

/** Q-62: a check left without its agent is not deleted; it is listed as not running, with the reason. */
function NotRunningSection({ source }: { source: AgentsSource }) {
  const t = messages.useT();
  const query = useNotRunning(source, true);
  const list = query.data?.items ?? [];
  if (query.isError) return <Banner tone="problem" announce="polite" title={t('orphansLoadError')} action={<Button variant="secondary" onClick={() => { void query.refetch(); }}>{t('retry')}</Button>} />;
  if (list.length === 0) return null;
  return (
    <section className="agents-section" aria-labelledby="agents-orphans-h">
      <h2 id="agents-orphans-h" className="agents-h2">{t('orphansTitle')} <span className="agents-count dz-text-muted">{t('orphansCount', { count: list.length })}</span></h2>
      <p className="agents-note dz-text-muted">{t('orphansText')}</p>
      {query.data?.truncated === true && <p className="agents-note dz-text-muted" role="note">{t('orphansTruncated', { count: list.length })}</p>}
      <div className="agents-scroll" role="region" aria-label={t('orphansTitle')} tabIndex={0}>
        <Table className="agents-table" caption={t('orphansTitle')}>
          <thead><tr><Th>{t('colCheck')}</Th><Th>{t('colService')}</Th><Th>{t('colReason')}</Th></tr></thead>
          <tbody>
            {list.map((c: NotRunningCheck) => (
              <tr key={c.id}>
                <Td><span className="agents-name">{c.name}</span></Td>
                <Td className="dz-text-muted">{c.serviceName}</Td>
                <Td><Tag variant="outline">{t('notRunning')}</Tag> <span className="dz-text-muted">{reasonText(t, c.reason)}</span></Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
    </section>
  );
}

// ---- enrolment --------------------------------------------------------------------------------------------------------------

/**
 * The one place where the agent token lives. It is held in the state of this dialog only: not in a query, not in a mutation (both
 * would keep it in the cache), not in the URL, storage or any log. Closing the dialog unmounts it and the value is gone.
 */
function TokenReveal({ name, token, install, onClose }: { name: string; token: string; install: InstallInput; onClose: () => void }) {
  const t = messages.useT();
  const [reminded, setReminded] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [tab, setTab] = useState('docker');
  const failed = (): void => { setCopyFailed(true); };
  return (
    <Dialog
      open
      onClose={() => { setReminded(true); }}
      dismissOnBackdrop={false}
      title={t('revealTitle', { name })}
      actions={<Button variant="primary" onClick={onClose}>{t('revealDone')}</Button>}
    >
      <p className="agents-warning" role="alert"><Warning size={16} aria-hidden="true" /> {t('revealWarning')}</p>
      <CodeBlock code={token} label={t('revealToken')} copyLabel={t('copy')} copiedLabel={t('copied')} onCopyError={failed} />
      <h3 className="agents-h3">{t('revealCommands')}</h3>
      <p className="agents-hint dz-text-muted">{t('revealCommandsHint')}</p>
      <Tabs
        label={t('revealCommands')}
        value={tab}
        onChange={setTab}
        items={[
          { id: 'docker', label: t('tabDocker'), panel: <Steps token={DOCKER_TOKEN_STEP} run={dockerCommand(install)} tokenLabel={t('commandDockerToken')} runLabel={t('commandDocker')} onCopyError={failed} /> },
          { id: 'helm', label: t('tabHelm'), panel: <Steps token={HELM_TOKEN_STEP} run={helmCommand(install)} tokenLabel={t('commandHelmToken')} runLabel={t('commandHelm')} onCopyError={failed} /> },
        ]}
      />
      {copyFailed && <p role="alert" className="agents-hint">{t('copyFailed')}</p>}
      {reminded && <p role="status" className="agents-hint">{t('revealEscape')}</p>}
    </Dialog>
  );
}

/** Two blocks, never one: the first asks for the token on the terminal and must be run on its own. */
function Steps({ token, run, tokenLabel, runLabel, onCopyError }: { token: string; run: string; tokenLabel: string; runLabel: string; onCopyError: () => void }) {
  const t = messages.useT();
  return (
    <div className="agents-steps">
      <h4 className="agents-h4">{t('step1')}</h4>
      <p className="agents-hint">{t('step1Note')}</p>
      <CodeBlock code={token} label={tokenLabel} copyLabel={t('copy')} copiedLabel={t('copied')} onCopyError={onCopyError} />
      <h4 className="agents-h4">{t('step2')}</h4>
      <CodeBlock code={run} label={runLabel} copyLabel={t('copy')} copiedLabel={t('copied')} onCopyError={onCopyError} />
    </div>
  );
}

interface Issued { readonly name: string; readonly token: string; readonly install: InstallInput }

/** Form, then (after the server answered) the reveal. The answer never leaves this component. */
function CreateAgentFlow({ source, onClose }: { source: AgentsSource; onClose: () => void }) {
  const t = messages.useT();
  const refresh = useRefreshAgents();
  const { key, settle } = useActionKey();
  const environments = useEnvironmentChoices(source);
  const [name, setName] = useState('');
  const [envIds, setEnvIds] = useState<readonly string[]>([]);
  const regions = storageRegions();
  const [region, setRegion] = useState<AgentRegion>(regions[0]);
  const [allow, setAllow] = useState('');
  const [discovery, setDiscovery] = useState(false);
  const [scan, setScan] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [issued, setIssued] = useState<Issued | null>(null);

  if (issued !== null) return <TokenReveal name={issued.name} token={issued.token} install={issued.install} onClose={onClose} />;

  const trimmed = name.trim();
  const nameError = trimmed === '' ? 'empty' : trimmed.length > NAME_MAX ? 'long' : null;
  const allowed = parseCidrs(allow);
  const allowError = allowed.invalid.length > 0 ? 'invalid' : allowed.tooMany ? 'many' : allowed.cidrs.length === 0 ? 'empty' : null;
  // the rule of the contract, the one the agent applies at start and POST /agents checks again (T-412, T-414); and each network
  // inside one of the typed allowed networks: the agent scans only what DOZOR_ALLOW_CIDRS permits, and that list is never widened here
  const scanned = parseDiscoveryCidrs(scan);
  const scanProblem = discovery ? formDiscoveryProblem(scanned, allowed.cidrs) : null;
  const envsEmpty = envIds.length === 0;
  const listText = (e: string | null, p: ReturnType<typeof parseCidrs>, empty: string): string | undefined =>
    e === null ? undefined : e === 'empty' ? empty : e === 'many' ? t('allowTooMany', { count: MAX_CIDRS }) : t('allowInvalid', { list: p.invalid.slice(0, 3).join(', ') });

  const submit = (): void => {
    setTouched(true);
    if (nameError !== null || envsEmpty || allowError !== null || scanProblem !== null || busy) return;
    setBusy(true);
    setError(null);
    // the consent goes to the server as O4 sends it: the server checks the same networks again and keeps nothing wider
    source.createAgent({ name: trimmed, envIds, discovery: discovery ? { cidrs: scanned.cidrs } : null }, key()).then(
      (answer) => {
        settle();
        setIssued({ name: answer.agent.name, token: answer.token, install: { name: answer.agent.name, ...(regions.length === 1 ? { url: `https://${window.location.host}` } : { region }), allowCidrs: allowed.cidrs, discoveryCidrs: discovery ? scanned.cidrs : null } });
        setBusy(false);
        void refresh();
      },
      (e: unknown) => {
        settle(e);
        setBusy(false);
        setError(e);
        // the answer may have been lost after the agent was made: the list tells
        void refresh();
      },
    );
  };
  const formId = 'agents-create';
  return (
    <Dialog
      open
      onClose={busy ? () => undefined : onClose}
      dismissOnBackdrop={false}
      title={t('createTitle')}
      actions={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>{t('createConfirm')}</Button>
        </>
      }
    >
      <form id={formId} className="agents-form" noValidate onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Field label={t('fieldName')} hint={t('nameHint')} required error={touched && nameError !== null ? (nameError === 'empty' ? t('nameEmpty') : t('nameTooLong', { count: NAME_MAX })) : undefined}>
          {(control) => <Input {...control} autoComplete="off" value={name} onChange={(e) => { setName(e.target.value); }} />}
        </Field>
        <fieldset className="agents-fieldset" aria-describedby="agents-envs-hint">
          <legend>{t('fieldEnvs')}</legend>
          {environments.isPending && <p role="status" className="agents-hint dz-text-muted">{t('envsLoading')}</p>}
          {environments.isError && <p role="alert" className="agents-hint">{t('envsFailed')} <Button variant="ghost" onClick={() => { void environments.refetch(); }}>{t('retry')}</Button></p>}
          {(environments.data ?? []).map((env) => (
            <Checkbox
              key={env.id}
              label={env.name}
              checked={envIds.includes(env.id)}
              onChange={(e) => { setEnvIds(e.target.checked ? [...envIds, env.id] : envIds.filter((id) => id !== env.id)); }}
            />
          ))}
          <p id="agents-envs-hint" className="agents-hint dz-text-muted">{t('envsHint')}</p>
          {touched && envsEmpty && <div className="dz-field-error" role="alert"><span>{t('envsError')}</span></div>}
        </fieldset>
        {regions.length > 1 && <Field label={t('fieldRegion')}>
          {(control) => (
            <Select {...control} value={region} onChange={(e) => { setRegion(e.target.value as AgentRegion); }}>
              {regions.map((r) => <option key={r} value={r}>{t(r === 'ru' ? 'regionRu' : 'regionEu')}</option>)}
            </Select>
          )}
        </Field>}
        <Field label={t('fieldAllow')} hint={t('allowHint')} required error={touched ? listText(allowError, allowed, t('allowEmpty')) : undefined}>
          {(control) => <Textarea {...control} rows={2} spellCheck={false} autoComplete="off" value={allow} onChange={(e) => { setAllow(e.target.value); }} />}
        </Field>
        <Checkbox label={t('discoveryLabel')} checked={discovery} onChange={(e) => { setDiscovery(e.target.checked); }} />
        <p className="agents-hint dz-text-muted">{t('discoveryHint')}</p>
        {discovery && (
          <Field
            label={t('fieldDiscovery')}
            hint={t('discoveryNetworksHint', { count: MAX_DISCOVERY_ADDRESSES })}
            required
            error={touched && scanProblem !== null ? discoveryText(t, scanProblem) : undefined}
          >
            {(control) => <Textarea {...control} rows={2} spellCheck={false} autoComplete="off" maxLength={MAX_DISCOVERY_TEXT} value={scan} onChange={(e) => { setScan(e.target.value); }} />}
          </Field>
        )}
        <ActionError error={error} texts={actionTexts(t, t('maybeCreated'))} className="agents-banner" />
      </form>
    </Dialog>
  );
}

// ---- removal ----------------------------------------------------------------------------------------------------------------

function RemoveDialog({ source, agent, onClose, onDone }: { source: AgentsSource; agent: AgentRow; onClose: () => void; onDone: (message: string) => void }) {
  const t = messages.useT();
  const refresh = useRefreshAgents();
  // a DELETE is safe to repeat (404 on the second one means it is gone): no idempotency key
  const action = useMutation({ mutationFn: () => source.deleteAgent(agent.id), onSettled: refresh });
  return (
    <Dialog
      open
      onClose={action.isPending ? () => undefined : onClose}
      title={t('removeTitle', { name: agent.name })}
      role="alertdialog"
      actions={
        <>
          <Button variant="ghost" onClick={onClose} disabled={action.isPending}>{t('cancel')}</Button>
          <Button variant="primary" loading={action.isPending} onClick={() => { action.mutateAsync().then(() => { onDone(t('removeDone', { name: agent.name })); onClose(); }, () => undefined); }}>{t('removeConfirm')}</Button>
        </>
      }
    >
      <p>{t('removeText')}</p>
      <p>{t('removeToken')}</p>
      <ActionError error={action.error} texts={actionTexts(t)} className="agents-banner" />
    </Dialog>
  );
}

// ---- the page ---------------------------------------------------------------------------------------------------------------

/** T3 agents. Company-level: for somebody who may not see agents nothing is requested and nothing is offered. */
export function AgentsView({ source }: { source: AgentsSource }) {
  const t = messages.useT();
  const actor = useActor();
  const visible = canViewAgents(actor);
  const canManage = canManageAgents(actor);
  const agents = useAgents(source, visible);
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<AgentRow | null>(null);
  const [notice, setNotice] = useState('');
  const list = agents.data ?? [];
  // X7 brings its own «Подключить агента»: the header does not offer a second one next to it (as G3 does with channels)
  const emptyShown = agents.isSuccess && list.length === 0;

  return (
    <div className="agents-page">
      <header className="agents-head">
        <h1 className="agents-h1">{t('title')}</h1>
        {visible && agents.data !== undefined && <span className="agents-count dz-text-muted">{t('count', { count: list.length })}</span>}
        {canManage && !emptyShown && (
          <Button className="agents-head-action" variant="primary" icon={<Plus size={16} aria-hidden="true" />} onClick={() => { setCreating(true); }}>{t('newAgent')}</Button>
        )}
      </header>
      <p role="status" className="agents-notice">{notice}</p>
      {!visible ? (
        <EmptyState icon={<Cpu size={30} />} title={t('title')} description={t('forbidden')} />
      ) : (
        <>
          <QueryState query={agents} texts={listQueryTexts(t)}>
            {list.length === 0 ? (
              // X7: what the list is for and the one next step (only for who may take it; the others read viewerNote below)
              <EmptyState
                icon={<Cpu size={30} />}
                titleLevel={2}
                title={t('emptyTitle')}
                description={t('emptyText')}
                {...(canManage ? { action: <Button variant="secondary" onClick={() => { setCreating(true); }}>{t('newAgent')}</Button> } : {})}
              />
            ) : (
              <div className="agents-scroll" role="region" aria-label={t('title')} tabIndex={0}>
                <Table className="agents-table" caption={t('title')}>
                  <thead>
                    <tr>
                      <Th>{t('colAgent')}</Th>
                      <Th>{t('colEnvs')}</Th>
                      <Th>{t('colSeen')}</Th>
                      <Th>{t('colStatus')}</Th>
                      {canManage && <Th><span className="dz-sr-only">{t('colActions')}</span></Th>}
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((a) => <AgentRowView key={a.id} agent={a} canManage={canManage} onRemove={setRemoving} />)}
                  </tbody>
                </Table>
              </div>
            )}
          </QueryState>
          <NotRunningSection source={source} />
          <p className="agents-note dz-text-muted">{t('outageNote')}</p>
          {!canManage && <p className="agents-note dz-text-muted">{t('viewerNote')}</p>}
        </>
      )}
      {creating && canManage && <CreateAgentFlow source={source} onClose={() => { setCreating(false); }} />}
      {removing !== null && canManage && <RemoveDialog source={source} agent={removing} onClose={() => { setRemoving(null); }} onDone={setNotice} />}
    </div>
  );
}

export default function AgentsPage() {
  const source = useAgentsSource();
  return source === null ? null : <AgentsView source={source} />;
}
