import { Checkbox } from '@dozor/ui/checkbox';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { CLOUD_REGIONS, type AgentInfo } from './contract';
import { useProblemText } from './Fields';
import { messages } from './messages';
import { SEVERITIES, type Errors, type Problem, type Values } from './model';

export interface AgentsState {
  readonly status: 'loading' | 'ready' | 'error';
  readonly list: readonly AgentInfo[];
}

export interface EnvOption {
  readonly id: string;
  readonly name: string;
}

const REGION_LABEL = { fra: 'regionFra', hel: 'regionHel', msk: 'regionMsk' } as const;

interface Props {
  readonly values: Values;
  readonly errors: Errors;
  readonly heartbeat: boolean;
  readonly runFrom: readonly string[];
  /** T-423: the quorum of the check can never be met (quorum.ts); null when it can or there is none. */
  readonly quorum: Problem | null;
  readonly envIds: readonly string[];
  readonly envs: readonly EnvOption[];
  readonly agents: AgentsState;
  readonly onValue: (id: string, v: string) => void;
  readonly onRunFrom: (next: readonly string[]) => void;
  readonly onEnvIds: (next: readonly string[]) => void;
}

const toggle = (list: readonly string[], item: string, on: boolean): string[] => (on ? [...list.filter((x) => x !== item), item] : list.filter((x) => x !== item));

/** "Откуда и как часто": interval, timeout, severity, locations and environments. A heartbeat runs by its own schedule: it has only severity and environments. */
export function CommonFields({ values, errors, heartbeat, runFrom, quorum, envIds, envs, agents, onValue, onRunFrom, onEnvIds }: Props) {
  const t = messages.useT();
  const text = useProblemText();
  const runError = text(errors['runFrom']);
  const envError = text(errors['envIds']);
  const offered = agents.list.filter((a) => a.envIds.some((id) => envIds.includes(id)));
  // a saved location the form does not offer (an agent that is gone or not listed) stays visible, so it is never kept or dropped unseen
  const known = new Set<string>([...CLOUD_REGIONS, ...offered.map((a) => `agent:${a.id}`)]);
  const unlisted = runFrom.filter((f) => !known.has(f));
  return (
    <section className="chk-section" aria-labelledby="chk-run">
      <h2 id="chk-run" className="chk-kicker">{t('secRun')}</h2>
      <div className="chk-grid chk-grid-3">
        {!heartbeat && (
          <>
            <Field label={t('fInterval')} error={text(errors['interval'])} required>
              {(c) => (
                <span className="chk-rule-input">
                  <Input {...c} name="interval" inputMode="numeric" autoComplete="off" value={values['interval'] ?? ''} onChange={(e) => { onValue('interval', e.target.value); }} />
                  <span className="chk-unit">{t('unitSec')}</span>
                </span>
              )}
            </Field>
            <Field label={t('fTimeout')} error={text(errors['timeout'])} required>
              {(c) => (
                <span className="chk-rule-input">
                  <Input {...c} name="timeout" inputMode="numeric" autoComplete="off" value={values['timeout'] ?? ''} onChange={(e) => { onValue('timeout', e.target.value); }} />
                  <span className="chk-unit">{t('unitMs')}</span>
                </span>
              )}
            </Field>
          </>
        )}
        <Field label={t('fSeverity')} error={text(errors['severity'])}>
          {(c) => (
            <Select {...c} name="severity" value={values['severity'] ?? 'critical'} onChange={(e) => { onValue('severity', e.target.value); }}>
              {SEVERITIES.map((s) => <option key={s} value={s}>{t(s === 'critical' ? 'sevCritical' : 'sevWarning')}</option>)}
            </Select>
          )}
        </Field>
      </div>

      {!heartbeat && (
        <fieldset className="chk-set" tabIndex={-1} data-invalid={runError === undefined ? undefined : 'true'} aria-describedby={runError === undefined ? undefined : 'chk-run-error'}>
          <legend>{t('fRunFrom')}</legend>
          <div className="chk-checks">
            {CLOUD_REGIONS.map((r) => (
              <Checkbox key={r} label={t(REGION_LABEL[r])} checked={runFrom.includes(r)} onChange={(e) => { onRunFrom(toggle(runFrom, r, e.target.checked)); }} />
            ))}
            {offered.map((a) => {
              const id = `agent:${a.id}`;
              return <Checkbox key={id} label={t(a.online ? 'agentName' : 'agentOffline', { name: a.name })} checked={runFrom.includes(id)} onChange={(e) => { onRunFrom(toggle(runFrom, id, e.target.checked)); }} />;
            })}
            {unlisted.map((id) => (
              <Checkbox key={id} label={t('runFromUnlisted', { id: id.startsWith('agent:') ? id.slice('agent:'.length) : id })} checked onChange={(e) => { onRunFrom(toggle(runFrom, id, e.target.checked)); }} />
            ))}
          </div>
          {agents.status === 'loading' && <p className="chk-quiet" role="status">{t('runFromLoading')}</p>}
          {agents.status === 'error' && <p className="chk-quiet" role="status">{t('runFromAgentsError')}</p>}
          {runError !== undefined && <p id="chk-run-error" className="dz-field-error chk-set-error"><WarningCircle size={14} aria-hidden="true" /><span>{runError}</span></p>}
          {/* the region stays mounted, so a warning that appears on a tick of a box is announced */}
          <p className="chk-warn chk-quorum" role="status">
            {quorum !== null && <><WarningCircle size={14} aria-hidden="true" /><span>{t(quorum.key, quorum.params)}</span></>}
          </p>
        </fieldset>
      )}

      <fieldset className="chk-set" tabIndex={-1} data-invalid={envError === undefined ? undefined : 'true'} aria-describedby={envError === undefined ? undefined : 'chk-env-error'}>
        <legend>{t('fEnvs')}</legend>
        <div className="chk-checks">
          {envs.map((e) => (
            <Checkbox key={e.id} label={e.name} checked={envIds.includes(e.id)} onChange={(ev) => { onEnvIds(toggle(envIds, e.id, ev.target.checked)); }} />
          ))}
        </div>
        {envError !== undefined && <p id="chk-env-error" className="dz-field-error chk-set-error"><WarningCircle size={14} aria-hidden="true" /><span>{envError}</span></p>}
      </fieldset>
    </section>
  );
}
