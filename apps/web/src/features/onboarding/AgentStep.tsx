import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Checkbox } from '@dozor/ui/checkbox';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Segmented } from '@dozor/ui/segmented';
import { CheckCircle } from '@phosphor-icons/react/dist/ssr/CheckCircle';
import { Circle } from '@phosphor-icons/react/dist/ssr/Circle';
import { CircleNotch } from '@phosphor-icons/react/dist/ssr/CircleNotch';
import { Copy } from '@phosphor-icons/react/dist/ssr/Copy';
import { useEffect, useState } from 'react';
import { isAbort, useActionKey } from '../../app/public';
import type { CreatedAgentInfo } from './contract';
import { messages } from './messages';
import { outcomeOf } from './outcome';
import type { OnboardingSource } from './source';

type Install = 'docker' | 'helm' | 'binary';

/** How long to wait between two looks at the agent list. */
export const POLL_MS = 4000;

interface Env {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

/** Looks at the agent list until the agent is online; a failed look is shown and tried again. */
function useConnected(source: OnboardingSource, agent: CreatedAgentInfo | null, pollMs: number): { connected: boolean; pollFailed: boolean } {
  const [connected, setConnected] = useState(false);
  const [pollFailed, setPollFailed] = useState(false);
  const id = agent?.id ?? null;
  useEffect(() => {
    if (id === null) return undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async (): Promise<void> => {
      try {
        const online = await source.onlineAgents(controller.signal);
        if (controller.signal.aborted) return;
        setPollFailed(false);
        if (online.has(id)) {
          setConnected(true);
          return;
        }
      } catch (e) {
        if (isAbort(e) || controller.signal.aborted) return;
        setPollFailed(true);
      }
      timer = setTimeout(() => { void look(); }, pollMs);
    };
    void look();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [source, id, pollMs]);
  return { connected, pollFailed };
}

/** O4: register an agent, show the install command (the token once), wait for the connection. The whole step may be skipped. */
export function AgentStep({ source, envs, onFinish, pollMs = POLL_MS }: { source: OnboardingSource; envs: readonly Env[]; onFinish: () => void; pollMs?: number }) {
  const t = messages.useT();
  const action = useActionKey();
  const [install, setInstall] = useState<Install>('docker');
  const [name, setName] = useState('');
  const [chosen, setChosen] = useState<readonly string[]>(() => envs.filter((e) => e.key === 'production').map((e) => e.id));
  const [agent, setAgent] = useState<CreatedAgentInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copy, setCopy] = useState<'idle' | 'done' | 'failed'>('idle');
  const { connected, pollFailed } = useConnected(source, agent, pollMs);

  const nameBad = name.trim() === '' || name.trim().length > 120;
  const envsBad = chosen.length === 0;

  const create = async (): Promise<void> => {
    setTouched(true);
    if (nameBad || envsBad || busy) return;
    setBusy(true);
    setError(null);
    try {
      const made = await source.createAgent({ name: name.trim(), env_ids: chosen }, action.key());
      action.settle();
      setAgent(made);
    } catch (e) {
      action.settle(e);
      const outcome = outcomeOf(e);
      setError(outcome === 'maybe' ? t('agentMaybeDone') : outcome === 'forbidden' ? t('agentForbidden') : t('agentCreateFailed'));
    } finally {
      setBusy(false);
    }
  };

  const command = agent === null ? '' : agent.install[install];

  const copyCommand = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(command);
      setCopy('done');
    } catch {
      setCopy('failed');
    }
  };

  return (
    <section className="ob-step ob-agent">
      <div className="ob-col">
        <header className="ob-head">
          <h1 className="ob-h1">{t('agentTitle')}</h1>
          <p className="ob-lead dz-text-muted">{t('agentText')}</p>
        </header>
        <Field label={t('installLabel')}>
          {(control) => (
            <Segmented<Install>
              {...control}
              value={install}
              onChange={(v) => { setInstall(v); setCopy('idle'); }}
              options={[{ value: 'docker', label: t('installDocker') }, { value: 'helm', label: t('installHelm') }, { value: 'binary', label: t('installBinary') }]}
            />
          )}
        </Field>
        {agent === null ? (
          <form className="ob-col" noValidate onSubmit={(e) => { e.preventDefault(); void create(); }}>
            <div className="ob-grid2">
              <Field label={t('agentName')} required error={touched && nameBad ? t('agentNameInvalid') : undefined}>
                {(control) => <Input {...control} value={name} maxLength={120} autoComplete="off" onChange={(e) => { setName(e.target.value); }} />}
              </Field>
              <fieldset className="ob-fieldset">
                <legend className="ob-legend">{t('agentEnvs')}</legend>
                <div className="ob-chips">
                  {envs.map((env) => (
                    <Checkbox
                      key={env.id}
                      label={env.name}
                      checked={chosen.includes(env.id)}
                      onChange={(e) => { setChosen((cur) => (e.target.checked ? [...cur, env.id] : cur.filter((x) => x !== env.id))); }}
                    />
                  ))}
                </div>
                {touched && envsBad && <span className="ob-note ob-bad" role="alert">{t('agentEnvsNone')}</span>}
              </fieldset>
            </div>
            {error !== null && <Banner tone="problem" announce="assertive" title={error} />}
            <div><Button type="submit" variant="secondary" loading={busy}>{busy ? t('agentCreating') : t('agentCreate')}</Button></div>
          </form>
        ) : (
          <div className="ob-col">
            <div className="ob-code-wrap">
              <pre className="ob-code" tabIndex={0} aria-label={t('commandLabel')}><code>{command}</code></pre>
              <Button variant="ghost" type="button" className="ob-copy" aria-label={t('copy')} onClick={() => { void copyCommand(); }}><Copy size={16} aria-hidden="true" /></Button>
            </div>
            <p className="ob-note dz-text-muted">{t('commandOnce')}</p>
            <p className="ob-note" role="status">{copy === 'done' ? t('copied') : copy === 'failed' ? t('copyFailed') : ''}</p>
          </div>
        )}
      </div>
      <div className="ob-col">
        <div className="ob-card ob-card-wait">
          <span className="ob-kicker">{t('waitKicker')}</span>
          <ul className="ob-steps" aria-live="polite">
            <li className={agent === null ? 'dz-text-muted' : ''}>
              {agent === null ? <Circle size={18} aria-hidden="true" /> : <CheckCircle size={18} aria-hidden="true" className="ob-ok" />}
              {t('waitToken')}
            </li>
            <li className={connected ? '' : 'dz-text-muted'}>
              {connected ? <CheckCircle size={18} aria-hidden="true" className="ob-ok" /> : agent === null ? <Circle size={18} aria-hidden="true" /> : <CircleNotch size={18} aria-hidden="true" className="ob-spin" />}
              {connected && agent !== null ? t('waitConnected', { name: agent.name }) : agent === null ? t('waitNotYet') : t('waitConnecting', { name: agent.name })}
            </li>
          </ul>
          {pollFailed && !connected && <p className="ob-note ob-bad" role="status">{t('waitPollFailed')}</p>}
        </div>
        <div className="ob-card">
          <span className="ob-kicker">{t('discoveredKicker')}</span>
          <span className="ob-note dz-text-muted">{t('discoveredText')}</span>
          <span className="ob-note dz-text-muted">{t('discoveredUnavailable')}</span>
        </div>
        <div className="ob-actions ob-actions-bottom">
          <Button type="button" variant="ghost" onClick={onFinish}>{t('later')}</Button>
          <Button type="button" variant="primary" className="ob-end" onClick={onFinish}>{t('finish')}</Button>
        </div>
      </div>
    </section>
  );
}
