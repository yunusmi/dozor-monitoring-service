import { Button } from '@dozor/ui/button';
import { Field } from '@dozor/ui/field';
import { Segmented } from '@dozor/ui/segmented';
import { Select } from '@dozor/ui/select';
import { Tag } from '@dozor/ui/tag';
import { CheckCircle } from '@phosphor-icons/react/dist/ssr/CheckCircle';
import { Play } from '@phosphor-icons/react/dist/ssr/Play';
import { XCircle } from '@phosphor-icons/react/dist/ssr/XCircle';
import type { ReactNode } from 'react';
import type { CertLevel } from './cert';
import { LEVEL_TAG } from './CertInfo';
import type { EnvOption } from './CommonFields';
import type { CheckKind, TestOutcome } from './contract';
import { messages } from './messages';
import { agentTestError, denialText, type MessageKey } from './model';

export type TestState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'running' }
  /**
   * `agent`: the run went through an agent, so its `error` codes have their own texts (agentTestError). `kind`: the kind it ran as; a
   * denial (`auth_failed`, `forbidden`) has a text by kind (denialText, T-426).
   */
  | { readonly phase: 'done'; readonly outcome: TestOutcome; readonly fresh: boolean; readonly agent: boolean; readonly kind: CheckKind }
  | { readonly phase: 'failed'; readonly message: MessageKey; readonly params?: Readonly<Record<string, string | number>> };

export interface FromOption {
  readonly value: string;
  readonly label: string;
}

interface Props {
  readonly state: TestState;
  readonly envs: readonly EnvOption[];
  readonly env: string;
  readonly onEnv: (id: string) => void;
  readonly froms: readonly FromOption[];
  readonly from: string;
  readonly onFrom: (v: string) => void;
  readonly heartbeat: boolean;
  /** The address the test starts from, `GET https://…/health`, or null when unknown. */
  readonly preview: string | null;
  /** An HTTP check in an environment where the service has no address. */
  readonly noAddress: boolean;
  /** The form has errors: a test cannot be started. */
  readonly invalid: boolean;
  /** What the panel says before the first run (a new check and a saved one differ in when a run is needed). */
  readonly idleText: string;
  readonly saveLabel: string;
  readonly canSave: boolean;
  readonly saving: boolean;
  readonly saveHint: string | null;
  readonly onRun: () => void;
  readonly onSave: () => void;
  readonly onCancel: () => void;
  readonly notice: ReactNode;
  /** K4 of an SSL test run: the days left the run answered (an assertion `days_left N`) and their level by the form's thresholds. */
  readonly certDays?: { readonly days: number; readonly level: CertLevel | null } | null;
}

const ms = (n: number | null): string => (n === null ? '-' : String(Math.round(n)));

export function TestPanel(p: Props) {
  const t = messages.useT();
  const { state } = p;
  const running = state.phase === 'running';
  const done = state.phase === 'done' ? state : null;
  const shown = done?.outcome ?? null;
  const dimmed = done !== null && !done.fresh;
  const agentText = done !== null && done.agent ? agentTestError(done.outcome.error) : null;
  // the code of a failure has a text only where one exists; anything else is shown as the data it is (T-419)
  const denial = done !== null && agentText === null ? denialText(done.outcome.error, done.kind) : null;
  let failure: string | null = null;
  if (shown !== null && shown.error !== null && shown.error !== '') {
    if (agentText !== null) failure = t(agentText);
    else if (denial !== null) failure = t('testError', { error: denial.detail === null ? t(denial.key) : t('failureWithDetail', { text: t(denial.key), detail: denial.detail }) });
    else failure = t('testError', { error: shown.error });
  }
  return (
    <aside className="chk-test" aria-labelledby="chk-test-title">
      <div className="chk-test-head">
        <h2 id="chk-test-title" className="chk-test-title">{t('testTitle')}</h2>
        {p.envs.length > 1 && (
          <Segmented label={t('testEnvLabel')} className="chk-test-env" value={p.env} options={p.envs.map((e) => ({ value: e.id, label: e.name }))} onChange={p.onEnv} />
        )}
      </div>
      {!p.heartbeat && p.froms.length > 1 && (
        <Field label={t('testFromLabel')}>
          {(c) => (
            <Select {...c} value={p.from} onChange={(e) => { p.onFrom(e.target.value); }}>
              {p.froms.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
            </Select>
          )}
        </Field>
      )}
      {p.preview !== null && <p className="chk-preview">{p.preview}</p>}
      {p.noAddress && <p className="chk-quiet" role="note">{t('testNoAddress')}</p>}

      <div className="chk-result" role="status" aria-live="polite">
        {state.phase === 'idle' && <p className="chk-quiet">{p.invalid ? t('testInvalid') : p.idleText}</p>}
        {running && <p className="chk-quiet">{t('testRunning')}</p>}
        {state.phase === 'failed' && <p className="chk-failure">{t(state.message, state.params)}</p>}
        {shown !== null && done !== null && (
          <div className={dimmed ? 'chk-outcome chk-outcome-stale' : 'chk-outcome'}>
            <p className={shown.ok ? 'chk-verdict' : 'chk-verdict chk-verdict-bad'}>
              {shown.ok ? <CheckCircle size={18} weight="fill" aria-hidden="true" /> : <XCircle size={18} weight="fill" aria-hidden="true" />}
              <span>{shown.ok ? t('testOk') : t('testFailed')}</span>
            </p>
            <div className="chk-tags">
              {shown.status !== null && <Tag variant={shown.ok ? 'neutral' : 'accent'}>{t('testStatus', { status: shown.status })}</Tag>}
              {shown.latencyMs !== null && <Tag variant="neutral">{t('testLatency', { ms: ms(shown.latencyMs) })}</Tag>}
              {p.certDays !== undefined && p.certDays !== null && (
                <Tag variant={p.certDays.level === null ? 'neutral' : LEVEL_TAG[p.certDays.level]}>
                  {p.certDays.days < 0 ? t('certTestExpired') : t('certTestDays', { count: p.certDays.days })}
                </Tag>
              )}
            </div>
            {failure !== null && <p className="chk-failure">{failure}</p>}
            {shown.assertions.length > 0 && (
              <ul className="chk-assertions" aria-label={t('testAssertions')}>
                {shown.assertions.map((a, i) => (
                  <li key={`${a.name}-${String(i)}`} className={a.ok ? undefined : 'chk-assert-bad'}>
                    {a.ok ? <CheckCircle size={16} aria-hidden="true" /> : <XCircle size={16} weight="fill" aria-hidden="true" />}
                    <span>{a.name}</span>
                  </li>
                ))}
              </ul>
            )}
            {shown.bodyPreview !== null && shown.bodyPreview !== '' && (
              <>
                <p className="chk-kicker">{t('testBody')}</p>
                <pre className="chk-body" tabIndex={0}>{shown.bodyPreview}</pre>
              </>
            )}
            <p className="chk-quiet">
              {t('testPhases', {
                dns: shown.phases.dns === null ? t('testPhasesNone') : ms(shown.phases.dns),
                tcp: shown.phases.tcp === null ? t('testPhasesNone') : ms(shown.phases.tcp),
                tls: shown.phases.tls === null ? t('testPhasesNone') : ms(shown.phases.tls),
                ttfb: shown.phases.ttfb === null ? t('testPhasesNone') : ms(shown.phases.ttfb),
              })}
            </p>
            {dimmed && <p className="chk-stale">{t('testStale')}</p>}
          </div>
        )}
      </div>

      <div className="chk-actions">
        <Button variant="ghost" icon={<Play size={16} aria-hidden="true" />} loading={running} disabled={p.saving} onClick={p.onRun}>
          {state.phase === 'idle' ? t('testRun') : t('testRerun')}
        </Button>
        <Button variant="primary" className="chk-save" loading={p.saving} disabled={!p.canSave} aria-describedby="chk-save-hint" onClick={p.onSave}>
          {p.saving ? t('saving') : p.saveLabel}
        </Button>
      </div>
      <p id="chk-save-hint" className="chk-quiet chk-save-hint">{p.saveHint ?? ''}</p>
      <div role="status" aria-live="polite" className="chk-notice">{p.notice}</div>
      <Button variant="ghost" onClick={p.onCancel} disabled={p.saving}>{t('cancel')}</Button>
    </aside>
  );
}
