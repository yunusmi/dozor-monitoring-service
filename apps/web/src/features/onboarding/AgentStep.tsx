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
import type { CreatedAgentInfo, DiscoveredEntry } from './contract';
import { messages } from './messages';
import { useFocusOnMount } from './focus';
import { keyMayRenew, outcomeOf } from './outcome';
import type { OnboardingSource } from './source';

type Install = 'docker' | 'helm' | 'binary';

/** How long to wait between two looks at the agent list. */
export const POLL_MS = 4000;

interface Env {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

/** The most the screen waits for the first connection before it stops asking and offers "check again". */
export const MAX_WAIT_MS = 15 * 60 * 1000;
/** The longest pause between two looks after failures. */
export const MAX_BACKOFF_MS = 60 * 1000;

/**
 * Looks at the agent list until the agent is online. A failed look is shown and the pause grows (x2 each time, at most a minute);
 * nothing is asked while the tab is hidden; after `maxWaitMs` it stops until `again()` is called.
 */
function useConnected(source: OnboardingSource, agent: CreatedAgentInfo | null, pollMs: number, maxWaitMs: number) {
  const [connected, setConnected] = useState(false);
  const [pollFailed, setPollFailed] = useState(false);
  const [gaveUp, setGaveUp] = useState(false);
  const [round, setRound] = useState(0);
  const id = agent?.id ?? null;
  useEffect(() => {
    if (id === null) return undefined;
    const controller = new AbortController();
    const deadline = Date.now() + maxWaitMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const onVisible = (): void => {
      if (!document.hidden) {
        document.removeEventListener('visibilitychange', onVisible);
        void look();
      }
    };
    const look = async (): Promise<void> => {
      if (document.hidden) {
        document.addEventListener('visibilitychange', onVisible);
        return;
      }
      if (Date.now() >= deadline) {
        setGaveUp(true);
        return;
      }
      try {
        const online = await source.onlineAgents(controller.signal);
        if (controller.signal.aborted) return;
        failures = 0;
        setPollFailed(false);
        if (online.has(id)) {
          setConnected(true);
          return;
        }
      } catch (e) {
        if (isAbort(e) || controller.signal.aborted) return;
        failures += 1;
        setPollFailed(true);
      }
      timer = setTimeout(() => { void look(); }, Math.min(MAX_BACKOFF_MS, pollMs * 2 ** Math.min(failures, 10)));
    };
    setGaveUp(false);
    void look();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [source, id, pollMs, maxWaitMs, round]);
  return { connected, pollFailed, gaveUp, again: () => { setRound((n) => n + 1); } };
}

type Found =
  | { readonly state: 'loading' }
  | { readonly state: 'done'; readonly items: readonly DiscoveredEntry[] }
  | { readonly state: 'failed' };

/**
 * "Found in the agent network". Fed by the API only when the source has `discovered` (no REST endpoint yet: T-252); without it the card
 * says discovery is not available. With it: asked once the agent is online, a failure is said with a retry.
 */
function DiscoveredCard({ source, agentId }: { source: OnboardingSource; agentId: string | null }) {
  const t = messages.useT();
  const load = source.discovered;
  const [found, setFound] = useState<Found>({ state: 'loading' });
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (load === undefined || agentId === null) return undefined;
    const controller = new AbortController();
    setFound({ state: 'loading' });
    const read = async (): Promise<void> => {
      try {
        const items = await load(agentId, controller.signal);
        if (!controller.signal.aborted) setFound({ state: 'done', items });
      } catch (e) {
        if (!controller.signal.aborted && !isAbort(e)) setFound({ state: 'failed' });
      }
    };
    void read();
    return () => { controller.abort(); };
  }, [load, agentId, round]);

  let body;
  if (load === undefined) body = <span className="ob-note dz-text-muted">{t('discoveredUnavailable')}</span>;
  else if (agentId === null) body = <span className="ob-note dz-text-muted">{t('discoveredWaiting')}</span>;
  else if (found.state === 'loading') body = <span className="ob-note dz-text-muted" role="status">{t('discoveredLoading')}</span>;
  else if (found.state === 'failed') {
    body = (
      <div className="ob-col">
        <span className="ob-note ob-bad" role="status">{t('discoveredFailed')}</span>
        <div><Button type="button" variant="secondary" onClick={() => { setRound((n) => n + 1); }}>{t('discoveredRetry')}</Button></div>
      </div>
    );
  } else if (found.items.length === 0) body = <span className="ob-note dz-text-muted" role="status">{t('discoveredEmpty')}</span>;
  else {
    body = (
      <ul className="ob-found" aria-label={t('discoveredKicker')}>
        {found.items.map((d, i) => <li key={`${String(i)}|${d.kind}|${d.host}|${String(d.port)}`} className="ob-mono">{t('discoveredItem', { kind: d.kind, host: d.host, port: String(d.port) })}</li>)}
      </ul>
    );
  }
  return (
    <div className="ob-card">
      <span className="ob-kicker">{t('discoveredKicker')}</span>
      {load === undefined && <span className="ob-note dz-text-muted">{t('discoveredText')}</span>}
      {body}
    </div>
  );
}

/** O4: register an agent, show the install command (the token once), wait for the connection. The whole step may be skipped. */
export function AgentStep({ source, envs, onNext, pollMs = POLL_MS, maxWaitMs = MAX_WAIT_MS }: { source: OnboardingSource; envs: readonly Env[]; onNext: () => void; pollMs?: number; maxWaitMs?: number }) {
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
  const { connected, pollFailed, gaveUp, again } = useConnected(source, agent, pollMs, maxWaitMs);
  const heading = useFocusOnMount<HTMLHeadingElement>();
  // after an unknown outcome the agent (and its token) may exist: the form is frozen and a retry repeats the same request with the same key
  const [frozen, setFrozen] = useState(false);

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
      if (keyMayRenew(e)) action.settle(e);
      const outcome = outcomeOf(e);
      setFrozen(outcome === 'maybe');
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
          <h1 className="ob-h1" tabIndex={-1} ref={heading}>{t('agentTitle')}</h1>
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
            <fieldset className="ob-grid2 ob-bare" disabled={frozen || busy}>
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
            </fieldset>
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
          {gaveUp && !connected && (
            <div className="ob-col">
              <p className="ob-note ob-bad" role="status">{t('waitGaveUp')}</p>
              <div><Button type="button" variant="secondary" onClick={again}>{t('waitAgain')}</Button></div>
            </div>
          )}
        </div>
        <DiscoveredCard source={source} agentId={connected && agent !== null ? agent.id : null} />
        <div className="ob-actions ob-actions-bottom">
          <Button type="button" variant="ghost" onClick={onNext}>{t('later')}</Button>
          <Button type="button" variant="primary" className="ob-end" onClick={onNext}>{t('toNotifications')}</Button>
        </div>
      </div>
    </section>
  );
}
