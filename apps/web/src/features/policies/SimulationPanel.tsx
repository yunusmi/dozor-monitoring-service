import { Button } from '@dozor/ui/button';
import { Segmented } from '@dozor/ui/segmented';
import { Play } from '@phosphor-icons/react/dist/ssr/Play';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useFormat } from '../../app/public';
import type { Severity } from '@dozor/core/oncall';
import { messages } from './messages';
import { localSteps, runSimulation, sameSteps, wholeNumber, type Directory, type PolicyDraft } from './model';
import { fallbackText, layerText, nobodyText, offsetText } from './present';
import type { PoliciesSource } from './source';

type Check = 'idle' | 'running' | 'same' | 'differs' | 'failed' | 'afterSave';

export interface SimulationPanelProps {
  draft: PolicyDraft;
  directory: Directory;
  source: PoliciesSource;
  /** The id of the saved policy when the form equals it: the server can then simulate the very same thing. */
  savedId: string | null;
  /** The clock; injected so that tests do not depend on the time of day. */
  now: () => number;
  /** The form shows its field errors (and the summary): the way out of "fix the errors". */
  onShowErrors: () => void;
}

/** The server's start time has the precision of a second: both sides plan from the same whole second. */
const wholeSecond = (ms: number): number => Math.floor(ms / 1000) * 1000;

/** R2 "Симуляция": the engine's `simulate` over the draft, recomputed on every edit. Never a second implementation of the plan. */
export function SimulationPanel({ draft, directory, source, savedId, now, onShowErrors }: SimulationPanelProps) {
  const t = messages.useT();
  const format = useFormat();
  const [startedAt, setStartedAt] = useState(() => wholeSecond(now()));
  const [severity, setSeverity] = useState<Severity>('critical');
  const [check, setCheck] = useState<Check>('idle');
  const [restarted, setRestarted] = useState('');
  const token = useRef(0);

  // a comparison belongs to the draft it was made for: an edit makes it stale
  useEffect(() => {
    token.current += 1;
    setCheck('idle');
    setRestarted('');
  }, [draft]);

  const result = useMemo(() => runSimulation(draft, directory, startedAt, severity, savedId ?? 'new'), [draft, directory, startedAt, severity, savedId]);
  const personName = (id: string): string => directory.people.find((p) => p.id === id)?.name ?? t('unknownPerson');
  const scheduleName = (id: string): string => directory.schedules.find((s) => s.id === id)?.name ?? '';
  const channelName = (id: string): string => directory.channels.find((c) => c.id === id)?.name ?? t('unknownTarget');

  const runTest = (): void => {
    const at = wholeSecond(now());
    setStartedAt(at);
    setRestarted(t('testRestarted', { time: format.time(at) }));
    token.current += 1;
    const mine = token.current;
    if (savedId === null) {
      setCheck('afterSave');
      return;
    }
    setCheck('running');
    source
      .simulate(savedId, at)
      .then((steps) => {
        if (mine !== token.current) return;
        setCheck(sameSteps(localSteps(draft, at, savedId), steps) ? 'same' : 'differs');
      })
      .catch(() => {
        if (mine === token.current) setCheck('failed');
      });
  };

  let body;
  if (result.kind === 'invalid') body = (
      <>
        <p className="policies-quiet dz-text-muted">{t('simInvalid')}</p>
        <Button variant="secondary" onClick={onShowErrors}>{t('showErrors')}</Button>
      </>
    );
  else if (result.kind === 'failed') body = <p className="policies-quiet policies-problem">{t('simFailed')}</p>;
  else {
    const { simulation } = result;
    const pause = wholeNumber(draft.repeatPauseMin);
    body = (
      <>
        <ol className="policies-sim" aria-label={t('simLabel')}>
          {simulation.rows.map((row) => (
            <li key={row.index} className="policies-sim-row">
              <span className="policies-sim-t">{offsetText(row.offsetMin, t)}</span>
              <span className="policies-sim-what">
                <span className="policies-sim-step">{row.cycle === 0 ? t('simStep', { level: row.level }) : t('simRepeatStep', { cycle: row.cycle, level: row.level })}</span>
                {' '}
                {row.recipients.map((r, i) => {
                  const sep = i > 0 ? ', ' : '';
                  if (r.type === 'channel') return <span key={`c${String(i)}`}>{sep}{channelName(r.channelId)}</span>;
                  if (r.type === 'nobody') return <span key={`n${String(i)}`} className="policies-problem">{sep}{nobodyText(r.reason, t)}</span>;
                  if (r.fallback !== undefined) return <span key={`f${String(i)}`} className="policies-problem">{sep}{fallbackText(personName(r.userId), r.fallback, t)}</span>;
                  const who = r.via === null ? personName(r.userId) : t('viaSchedule', { name: personName(r.userId), schedule: scheduleName(r.via.scheduleId), layer: layerText(r.via.layer, t) });
                  return <span key={`u${String(i)}`}>{sep}{who}{r.muted ? ` · ${t('mutedCritical')}` : ''}</span>;
                })}
              </span>
            </li>
          ))}
        </ol>
        <p className="policies-quiet dz-text-muted">{simulation.afterLast.repeatTimes > 0 ? t('afterRepeat', { count: simulation.afterLast.repeatTimes, pause }) : t('afterEnd')}</p>
        {simulation.warnings.map((w) => (
          <p key={`${String(w.cycle)}-${w.scheduleId}-${w.userId}`} className="policies-problem policies-quiet">{t('warnSame', { name: personName(w.userId), levels: w.levels.join(', ') })}</p>
        ))}
      </>
    );
  }

  const status = check === 'running' ? t('checkRunning') : check === 'same' ? t('checkSame') : check === 'differs' ? t('checkDiffers') : check === 'failed' ? t('checkFailed') : check === 'afterSave' ? t('checkAfterSave') : '';

  return (
    <section className="policies-panel-block" aria-labelledby="policies-sim-title">
      <h2 id="policies-sim-title" className="policies-kicker">{t('simTitle')}</h2>
      <div className="policies-sim-head">
        <Segmented<Severity>
          label={t('simSeverity')}
          value={severity}
          onChange={setSeverity}
          options={[{ value: 'critical', label: t('sevCritical') }, { value: 'warning', label: t('sevWarning') }]}
        />
        <span className="policies-quiet dz-text-muted">{t('simStart', { time: format.time(startedAt) })}</span>
      </div>
      <div className="policies-sim-box">{body}</div>
      <p className="policies-quiet dz-text-muted">{t('simNote')}</p>
      <Button variant="secondary" icon={<Play size={16} aria-hidden="true" />} onClick={runTest}>{t('testIncident')}</Button>
      <p role="status" className={check === 'differs' || check === 'failed' ? 'policies-quiet policies-problem' : 'policies-quiet dz-text-muted'}>{status === '' ? restarted : status}</p>
    </section>
  );
}
