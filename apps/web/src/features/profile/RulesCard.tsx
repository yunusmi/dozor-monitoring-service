import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { Tag } from '@dozor/ui/tag';
import { Toggle } from '@dozor/ui/toggle';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { isAbort, isApiError, queryKey, useSession } from '../../app/public';
import { mayHaveBeenApplied } from './failures';
import { messages, type MessageKey } from './messages';
import { PERSONAL_CHANNELS, RULE_LIMITS, RULE_SEVERITIES, isPersonalChannel, type PersonalChannel, type PersonalRule, type PersonalRules, type ProfileSource, type RuleSeverity, type RulesWrite } from './source';

const CHANNEL_KEY: Readonly<Record<string, MessageKey>> = { push: 'channelPush', telegram: 'channelTelegram', email: 'channelEmail' };
const SEVERITY_KEY: Readonly<Record<RuleSeverity, MessageKey>> = { critical: 'editCritical', warning: 'editWarning' };
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
/** What a switched-on rule or quiet hours start from (M5 shows «Тихие часы 00–08»); the person sees them before anything is saved. */
const NEW_STEP_CHANNEL: PersonalChannel = 'push';
const NEW_QUIET = { from: '00:00', to: '08:00' } as const;

// ---- the draft of the editor (pure, exported for the tests) ----

export interface DraftStep {
  readonly key: number;
  readonly channel: PersonalChannel;
  /** Minutes as typed ("0", "1.5"). A stored delay is shown by minutesText, which reads back to exactly the stored seconds. */
  readonly delayText: string;
}

export interface DraftRule {
  readonly own: boolean;
  readonly steps: readonly DraftStep[];
  readonly onlyOnShift: boolean;
  readonly quiet: boolean;
  readonly from: string;
  readonly to: string;
  /** quiet_hours.timezone as stored (not edited here), sent back while quiet hours stay on. */
  readonly timezone: string | undefined;
}

export interface Draft {
  readonly rules: Readonly<Record<RuleSeverity, DraftRule>>;
  /** null: the server does not report the switch; it is neither shown nor sent. */
  readonly recovery: boolean | null;
}

/** Whole minutes plainly, others to two decimals: off by at most 0.3 s, so readMinutes gives back the same whole seconds. */
export function minutesText(seconds: number): string {
  return seconds % 60 === 0 ? String(seconds / 60) : String(Math.round((seconds / 60) * 100) / 100);
}

export function draftOf(current: PersonalRules, nextKey: () => number): Draft {
  const rule = (severity: RuleSeverity): DraftRule => {
    const stored = current.rules.find((r) => r.severity === severity);
    const steps = (stored?.steps ?? []).flatMap((s): DraftStep[] => {
      if (!isPersonalChannel(s.channel)) return [];
      return [{ key: nextKey(), channel: s.channel, delayText: minutesText(s.delaySeconds) }];
    });
    return {
      own: stored !== undefined,
      steps: steps.length > 0 ? steps : [{ key: nextKey(), channel: NEW_STEP_CHANNEL, delayText: '0' }],
      onlyOnShift: stored?.onlyOnShift ?? false,
      quiet: (stored?.quietHours ?? null) !== null,
      from: stored?.quietHours?.from ?? NEW_QUIET.from,
      to: stored?.quietHours?.to ?? NEW_QUIET.to,
      timezone: stored?.quietHours?.timezone,
    };
  };
  return { rules: { critical: rule('critical'), warning: rule('warning') }, recovery: current.recovery };
}

const DELAY = /^\d{1,2}(?:\.\d{1,2})?$/;

/** Seconds of a step, or null when the text is not 0..RULE_LIMITS.maxDelayS seconds of whole or decimal minutes. */
export function delaySeconds(step: DraftStep): number | null {
  const seconds = readMinutes(step.delayText);
  return seconds !== null && Number.isInteger(seconds) && seconds >= 0 && seconds <= RULE_LIMITS.maxDelayS ? seconds : null;
}

function readMinutes(text: string): number | null {
  const normal = text.trim().replace(',', '.');
  if (!DELAY.test(normal)) return null;
  const minutes = Number(normal);
  return Number.isFinite(minutes) ? Math.round(minutes * 60) : null;
}

export interface DraftErrors {
  /** Keyed `<severity>.<step key>`. */
  readonly steps: Readonly<Record<string, MessageKey>>;
  readonly quiet: Readonly<Partial<Record<RuleSeverity, { readonly from?: MessageKey; readonly to?: MessageKey }>>>;
}

/** The PUT of the draft, or the errors that keep it from being sent. Nothing out of the limits of Q-52 is ever sent. */
export function writeOf(draft: Draft): { readonly write: RulesWrite } | { readonly errors: DraftErrors } {
  const steps: Record<string, MessageKey> = {};
  const quiet: Partial<Record<RuleSeverity, { from?: MessageKey; to?: MessageKey }>> = {};
  const rules: PersonalRule[] = [];
  for (const severity of RULE_SEVERITIES) {
    const d = draft.rules[severity];
    if (!d.own) continue;
    // a stored rule of before Q-52 may hold more steps than the limit: the extra ones are marked, never dropped in silence
    const read = d.steps.map((s, index) => {
      const seconds = delaySeconds(s);
      if (index >= RULE_LIMITS.maxSteps) steps[`${severity}.${String(s.key)}`] = 'stepsTooMany';
      else if (seconds === null) steps[`${severity}.${String(s.key)}`] = 'delayInvalid';
      return { channel: s.channel, delaySeconds: seconds ?? 0 };
    });
    if (d.quiet) {
      const from: MessageKey | undefined = CLOCK.test(d.from) ? undefined : 'quietInvalid';
      let to: MessageKey | undefined = CLOCK.test(d.to) ? undefined : 'quietInvalid';
      if (from === undefined && to === undefined && d.from === d.to) to = 'quietSame';
      if (from !== undefined || to !== undefined) quiet[severity] = { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) };
    }
    rules.push({
      severity,
      steps: read,
      quietHours: d.quiet ? { from: d.from, to: d.to, ...(d.timezone === undefined ? {} : { timezone: d.timezone }) } : null,
      onlyOnShift: d.onlyOnShift,
    });
  }
  if (Object.keys(steps).length > 0 || Object.keys(quiet).length > 0) return { errors: { steps, quiet } };
  return { write: { rules, ...(draft.recovery === null ? {} : { recovery: draft.recovery }) } };
}

/** The same rules as read (the order of the server kept): a read that brings nothing new is no change. */
export function sameRules(a: PersonalRules, b: PersonalRules): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The rules as read hold exactly what a PUT sent (both through the same draft, so the order and the optional keys are alike). A stored
 * set the editor would refuse to send, or rules it could not read, never hold it.
 */
export function holdsWrite(current: PersonalRules, sent: RulesWrite): boolean {
  if (current.unreadable > 0) return false;
  const stored = writeOf(draftOf(current, () => 0));
  return 'write' in stored && JSON.stringify(stored.write) === JSON.stringify(sent);
}

// ---- view ----

function RuleRow({ rule }: { rule: PersonalRule }) {
  const t = messages.useT();
  const step = (s: PersonalRule['steps'][number]): string => {
    const channel = t(CHANNEL_KEY[s.channel] ?? 'channelUnknown');
    if (s.delaySeconds === 0) return t('stepNow', { channel });
    if (s.delaySeconds % 60 === 0) return t('stepAfterMin', { channel, minutes: s.delaySeconds / 60 });
    return t('stepAfterSec', { channel, seconds: s.delaySeconds });
  };
  return (
    <li className="profile-rule">
      <span className="profile-rule-when">{rule.severity === 'critical' ? t('ruleCritical') : t('ruleWarning')}</span>
      <span className="profile-chips">
        {rule.steps.map((s, i) => <Tag key={`${String(i)}-${s.channel}`} variant="neutral">{step(s)}</Tag>)}
        {rule.quietHours !== null && <Tag variant="neutral">{t('ruleQuiet', { from: rule.quietHours.from, to: rule.quietHours.to })}</Tag>}
        {rule.onlyOnShift && <Tag variant="neutral">{t('ruleOnShift')}</Tag>}
      </span>
    </li>
  );
}

const readRetry = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

/** X1 «Мои правила оповещения» with the M5 switches: shown, and edited in place (PUT /me/notification-rules of the chosen company). */
export function RulesCard({ source }: { source: ProfileSource }) {
  const t = messages.useT();
  const client = useQueryClient();
  const { company } = useSession();
  const key = queryKey({ orgId: company?.id ?? '', envId: null }, 'profile', 'rules');
  const rules = useQuery({ queryKey: key, queryFn: ({ signal }) => source.loadRules(signal), enabled: company !== undefined && company !== null, retry: readRetry });
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  // a change of company closes the editor: the draft belongs to the rules of the company it was opened for
  const companyId = company?.id;
  useEffect(() => { setEditing(false); setSaved(false); }, [companyId]);

  let body;
  if (company === undefined || company === null) body = <p className="profile-meta">{t('rulesNoCompany')}</p>;
  else if (rules.isPending) body = <p role="status" className="profile-meta">{t('loading')}</p>;
  // T-460: a failed re-read while editing (the one after a lost answer comes exactly when the network is down) keeps the draft open on
  // the rules read last, instead of replacing the editor with the error
  else if (editing && rules.data !== undefined) {
    body = (
      <RulesEditor
        current={rules.data}
        source={source}
        onSaved={(next) => { client.setQueryData(key, next); setEditing(false); setSaved(true); }}
        onStale={() => { void client.invalidateQueries({ queryKey: key }); }}
        onCancel={() => { setEditing(false); }}
      />
    );
  } else if (rules.isError) body = <p className="profile-meta">{t('rulesError')} <Button variant="ghost" onClick={() => { void rules.refetch(); }}>{t('rulesRetry')}</Button></p>;
  else {
    const data = rules.data;
    const editable = data.unreadable === 0;
    body = (
      <>
        {data.rules.length === 0
          ? <p className="profile-meta">{t('rulesEmpty')}</p>
          : <ul className="profile-rules">{data.rules.map((r) => <RuleRow key={r.severity} rule={r} />)}</ul>}
        {data.recovery !== null && <p className="profile-meta">{t(data.recovery ? 'recoveryOn' : 'recoveryOff')}</p>}
        <p className="profile-meta">{t('rulesCompany', { name: company.name })}</p>
        {editable
          ? <div className="profile-row"><Button variant="secondary" onClick={() => { setEditing(true); setSaved(false); }}>{t('rulesEdit')}</Button></div>
          : <p className="profile-meta">{t('rulesReadOnly')}</p>}
      </>
    );
  }
  return (
    <section className="profile-block" aria-labelledby="profile-rules-h">
      <h2 id="profile-rules-h" className="profile-kicker">{t('rulesKicker')}</h2>
      {body}
      <p role="status" className="dz-sr-only">{saved ? t('rulesSaved') : ''}</p>
      {saved && !editing && <p className="profile-meta" aria-hidden="true">{t('rulesSaved')}</p>}
    </section>
  );
}

// ---- editor ----

/** How many saves with an unknown outcome the editor remembers to recognise the person's own landed save (T-462). */
const UNANSWERED_KEPT = 5;

interface EditorProps {
  readonly current: PersonalRules;
  readonly source: ProfileSource;
  readonly onSaved: (next: PersonalRules) => void;
  readonly onStale: () => void;
  readonly onCancel: () => void;
}

function RulesEditor({ current, source, onSaved, onStale, onCancel }: EditorProps) {
  const t = messages.useT();
  const counter = useRef(0);
  const nextKey = (): number => { counter.current += 1; return counter.current; };
  const [draft, setDraft] = useState<Draft>(() => draftOf(current, nextKey));
  // T-460: the rules the draft was opened on. A read that brings other rules (a background refetch, the re-read after a lost answer)
  // is said above the form instead of passing unseen under the draft.
  const [base] = useState(current);
  const [errors, setErrors] = useState<DraftErrors | null>(null);
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);
  // What the last save with an unknown outcome sent, until the person touches the draft or saves again: a read that holds exactly it
  // proves the save landed, and the editor ends as a save does (as the address dialog of a service, T-457).
  const [sent, setSent] = useState<RulesWrite | null>(null);
  // T-462: every save of this editor whose outcome stayed unknown, kept after the person edits on (unlike `sent`). Rules read later that
  // hold one of them may be the person's own save that landed: never presented as a change made by someone else.
  const [unanswered, setUnanswered] = useState<readonly RulesWrite[]>([]);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const landed = sent !== null && holdsWrite(current, sent);
  const finished = useRef(false);
  useEffect(() => {
    if (!landed || finished.current) return;
    finished.current = true;
    onSaved(current);
  }, [landed, current, onSaved]);
  const moved = !landed && !sameRules(base, current);
  const maybeMine = moved && unanswered.some((write) => holdsWrite(current, write));
  const changed = moved && !maybeMine;
  // The "no answer" failure belongs to the LATEST unanswered save (both are set together, and any later save replaces the failure). It
  // gives way only when the rules read hold that very save; an earlier save that landed says nothing about the latest one (T-462 review).
  const latest = unanswered.at(-1);
  const failureAnswered = maybeMine && failure === 'rulesFailMaybe' && latest !== undefined && holdsWrite(current, latest);

  const touch = (): void => {
    setErrors(null);
    setSent(null);
  };
  const change = (severity: RuleSeverity, patch: (rule: DraftRule) => DraftRule): void => {
    setDraft((d) => ({ ...d, rules: { ...d.rules, [severity]: patch(d.rules[severity]) } }));
    touch();
  };
  const changeStep = (severity: RuleSeverity, stepKey: number, patch: Partial<Pick<DraftStep, 'channel' | 'delayText'>>): void => {
    change(severity, (r) => ({ ...r, steps: r.steps.map((s) => (s.key === stepKey ? { ...s, ...patch } : s)) }));
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const result = writeOf(draft);
    if ('errors' in result) {
      setErrors(result.errors);
      setFailure('rulesFixFields');
      return;
    }
    setBusy(true);
    setFailure(null);
    setSent(null);
    try {
      const next = await source.saveRules(result.write);
      onSaved(next);
    } catch (error) {
      if (!isAbort(error)) {
        const maybe = mayHaveBeenApplied(error);
        if (maybe) onStale();
        if (mounted.current) {
          if (maybe) {
            setSent(result.write);
            // bounded: the person saves by hand, and only the latest few can still be what the server holds
            setUnanswered((list) => [...list.slice(-(UNANSWERED_KEPT - 1)), result.write]);
            setFailure('rulesFailMaybe');
          } else if (isApiError(error, 'forbidden') || isApiError(error, 'env_scope_denied')) setFailure('rulesFailForbidden');
          else if (isApiError(error, 'validation_failed')) setFailure('rulesFailValidation');
          else setFailure('rulesFailGeneric');
        }
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <form className="profile-rules-form" onSubmit={(e) => { void submit(e); }} noValidate>
      {/* the "no answer" text is replaced by the one below once a read shows what that same save sent */}
      {failure !== null && !landed && !failureAnswered && <Banner tone="problem" announce="assertive" title={t(failure)} />}
      {(changed || maybeMine) && (
        <Banner
          tone="notice"
          announce="polite"
          title={t(maybeMine ? 'rulesMaybeMineTitle' : 'rulesChangedTitle')}
          // T-462: the action ends the editor, so it says that the draft goes
          action={<Button variant="ghost" disabled={busy} onClick={onCancel}>{t('rulesChangedShow')}</Button>}
        >
          {t(maybeMine ? 'rulesMaybeMineText' : 'rulesChangedText')}
        </Banner>
      )}
      {RULE_SEVERITIES.map((severity) => {
        const rule = draft.rules[severity];
        const quietErrors = errors?.quiet[severity];
        return (
          <fieldset key={severity} className="profile-rule-edit" disabled={busy}>
            <legend className="profile-rule-legend">{t(SEVERITY_KEY[severity])}</legend>
            <Toggle checked={rule.own} label={t('ruleOwn')} onChange={(own) => { change(severity, (r) => ({ ...r, own })); }} />
            {!rule.own && <p className="profile-meta">{t('ruleOwnHint')}</p>}
            {rule.own && (
              <>
                <ol className="profile-steps">
                  {rule.steps.map((step, index) => {
                    const n = index + 1;
                    const error = errors?.steps[`${severity}.${String(step.key)}`];
                    return (
                      <li key={step.key} className="profile-step" role="group" aria-label={t('stepN', { n })}>
                        <Field label={t('stepChannel')}>
                          {(c) => (
                            <Select {...c} value={step.channel} onChange={(e) => { const v = e.target.value; if (isPersonalChannel(v)) changeStep(severity, step.key, { channel: v }); }}>
                              {PERSONAL_CHANNELS.map((ch) => <option key={ch} value={ch}>{t(CHANNEL_KEY[ch] ?? 'channelUnknown')}</option>)}
                            </Select>
                          )}
                        </Field>
                        <Field label={t('stepDelay')} error={error === undefined ? undefined : t(error)}>
                          {(c) => <Input {...c} inputMode="decimal" autoComplete="off" maxLength={5} value={step.delayText} onChange={(e) => { changeStep(severity, step.key, { delayText: e.target.value }); }} />}
                        </Field>
                        <Button
                          variant="ghost"
                          aria-label={t('stepRemove', { n })}
                          disabled={rule.steps.length <= 1}
                          onClick={() => { change(severity, (r) => ({ ...r, steps: r.steps.filter((s) => s.key !== step.key) })); }}
                        >
                          ×
                        </Button>
                      </li>
                    );
                  })}
                </ol>
                <div className="profile-row">
                  <Button
                    variant="ghost"
                    disabled={rule.steps.length >= RULE_LIMITS.maxSteps}
                    onClick={() => { change(severity, (r) => ({ ...r, steps: [...r.steps, { key: nextKey(), channel: NEW_STEP_CHANNEL, delayText: '0' }] })); }}
                  >
                    {t('stepAdd')}
                  </Button>
                </div>
                <Toggle checked={rule.onlyOnShift} label={<>{t('onlyOnShift')} <span className="profile-meta">{t('onlyOnShiftHint')}</span></>} onChange={(onlyOnShift) => { change(severity, (r) => ({ ...r, onlyOnShift })); }} />
                <Toggle checked={rule.quiet} label={t('quietHours')} onChange={(quiet) => { change(severity, (r) => ({ ...r, quiet })); }} />
                {rule.quiet && (
                  <div className="profile-quiet">
                    <Field label={t('quietFrom')} error={quietErrors?.from === undefined ? undefined : t(quietErrors.from)}>
                      {(c) => <Input {...c} type="time" value={rule.from} onChange={(e) => { const from = e.target.value; change(severity, (r) => ({ ...r, from })); }} />}
                    </Field>
                    <Field label={t('quietTo')} error={quietErrors?.to === undefined ? undefined : t(quietErrors.to)}>
                      {(c) => <Input {...c} type="time" value={rule.to} onChange={(e) => { const to = e.target.value; change(severity, (r) => ({ ...r, to })); }} />}
                    </Field>
                    <p className="profile-meta">{t('quietHint')}</p>
                  </div>
                )}
              </>
            )}
          </fieldset>
        );
      })}
      {draft.recovery !== null && (
        <Toggle
          checked={draft.recovery}
          disabled={busy}
          label={<>{t('recoveryToggle')} <span className="profile-meta">{t('recoveryHint')}</span></>}
          onChange={(recovery) => { setDraft((d) => ({ ...d, recovery })); touch(); }}
        />
      )}
      <div className="profile-row">
        <Button variant="primary" type="submit" loading={busy}>{t('rulesSave')}</Button>
        <Button variant="ghost" disabled={busy} onClick={onCancel}>{t('rulesCancel')}</Button>
      </div>
    </form>
  );
}
