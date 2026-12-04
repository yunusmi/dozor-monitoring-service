import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Button } from '@dozor/ui/button';
import { Check } from '@phosphor-icons/react/dist/ssr/Check';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useEffect, useMemo, useState } from 'react';
import { isAbort } from '../../app/public';
import { probeRequestIsValid } from './contract';
import { probePlan, targetKey } from './logic';
import { messages } from './messages';
import type { ServicesSource } from './source';
import { isForbidden } from './useServices';

export type ProbeOutcome = { kind: 'ok'; ms: number | null } | { kind: 'down' } | { kind: 'unknown' } | { kind: 'forbidden' };

/** `internal` is decided in the browser: such an address is never sent to the cloud probe. */
export type ProbeState = { checking: boolean; outcome: ProbeOutcome | null; internal: boolean; agentOnly: boolean };

/** A new address is probed after the typing pauses; a slower answer of an older address is never shown for the new one. */
export const PROBE_DELAY_MS = 500;

export function useProbe(source: ServicesSource, envId: string, type: string, value: string, again: number): ProbeState {
  const plan = useMemo(() => probePlan(type, value), [type, value]);
  const target = plan.kind === 'cloud' ? plan.target : null;
  const key = targetKey(target);
  const [result, setResult] = useState<{ key: string; again: number; outcome: ProbeOutcome } | null>(null);

  useEffect(() => {
    if (target === null) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const request = { kind: 'tcp', config: { host: target.host, port: target.port }, env_id: envId, run_from: 'fra' } as const;
      // a request the contract would refuse is never sent
      if (!probeRequestIsValid(request)) {
        setResult({ key, again, outcome: { kind: 'unknown' } });
        return;
      }
      source
        .probe(request, controller.signal)
        .then((answer) => {
          if (controller.signal.aborted) return;
          const outcome: ProbeOutcome = answer.ok ? { kind: 'ok', ms: answer.latency_ms === null ? null : Math.round(answer.latency_ms) } : { kind: 'down' };
          setResult({ key, again, outcome });
        })
        .catch((error: unknown) => {
          if (isAbort(error) || controller.signal.aborted) return;
          setResult({ key, again, outcome: isForbidden(error) ? { kind: 'forbidden' } : { kind: 'unknown' } });
        });
    }, PROBE_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [source, envId, target, key, again]);

  const fresh = target !== null && result !== null && result.key === key && result.again === again;
  return { checking: target !== null && !fresh, outcome: fresh ? result.outcome : null, internal: plan.kind === 'internal', agentOnly: plan.kind === 'agentOnly' };
}

export interface AddressRowProps {
  source: ServicesSource;
  envId: string;
  envName: string;
  type: string;
  value: string;
  onChange: (value: string) => void;
  /** Already translated; shown on the field. */
  error: string | null;
  onBlur: () => void;
}

/** One environment of the wizard: the address field and the live answer of the reachability probe under it. */
export function AddressRow({ source, envId, envName, type, value, onChange, error, onBlur }: AddressRowProps) {
  const t = messages.useT();
  const [again, setAgain] = useState(0);
  const { checking, outcome, internal, agentOnly } = useProbe(source, envId, type, value, again);
  const hasValue = value.trim() !== '';

  let status = null;
  if (hasValue && error === null) {
    if (internal) status = <span className="svc-probe">{t('probeInternal')}</span>;
    else if (agentOnly) status = <span className="svc-probe">{t('probeAgentOnly')}</span>;
    else if (checking) status = <span className="svc-probe">{t('probeChecking')}</span>;
    else if (outcome?.kind === 'ok') status = <span className="svc-probe"><Check size={14} aria-hidden="true" /> {outcome.ms === null ? t('probeOkNoTime') : t('probeOk', { ms: outcome.ms })}</span>;
    else if (outcome?.kind === 'down') {
      status = (
        <span className="svc-probe svc-probe-warn">
          <Warning size={14} aria-hidden="true" /> {t('probeDown')}
          <span className="svc-probe-hint"> {t('probeDownHint')}</span>
        </span>
      );
    } else if (outcome !== null) {
      status = (
        <span className="svc-probe svc-probe-warn">
          <Warning size={14} aria-hidden="true" /> {outcome.kind === 'forbidden' ? t('probeForbidden') : t('probeUnknown')}
          {outcome.kind === 'unknown' && <Button variant="ghost" onClick={() => { setAgain((n) => n + 1); }}>{t('probeRetry')}</Button>}
        </span>
      );
    }
  }

  return (
    <Field label={t('addressLabel', { env: envName })} error={error} hint={<span role="status" aria-live="polite">{status}</span>}>
      {(control) => (
        <Input {...control} value={value} className="svc-mono" maxLength={2048} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(e) => { onChange(e.target.value); }} onBlur={onBlur} />
      )}
    </Field>
  );
}
