import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { useEffect, useRef, useState } from 'react';
import { isApiError } from '../../app/public';
import { mayHaveBeenApplied } from './OverrideDialog';
import { messages, type MessageKey } from './messages';
import type { OnCallSource, OverrideRow } from './source';

/** What the screen says after a delete: a quiet note or a problem, and whether the data must be read again. */
export interface DeleteOutcome {
  readonly key: MessageKey;
  readonly tone: 'note' | 'problem';
  readonly refresh: boolean;
}

/**
 * The refusals of `DELETE /schedules/{id}/overrides/{override_id}` (see source.ts). 404: the override is gone (somebody else deleted it,
 * or our own earlier try went through), which is what the user wanted: a note, not a problem. 409 `invalid_state`: one code for three
 * reasons the client cannot tell apart (it has ended, Q-40 without it, more than 2000 overrides in its range), so one text names them.
 */
export function deleteOutcomeOf(error: unknown): DeleteOutcome {
  if (mayHaveBeenApplied(error)) return { key: 'deleteMaybe', tone: 'problem', refresh: true };
  if (isApiError(error)) {
    switch (error.code) {
      case 'not_found':
        return { key: 'deleteGone', tone: 'note', refresh: true };
      case 'invalid_state':
        return { key: 'deleteRefused', tone: 'problem', refresh: true };
      case 'forbidden':
      case 'insufficient_scope':
      case 'env_scope_denied':
        return { key: 'failForbidden', tone: 'problem', refresh: false };
      default:
        break;
    }
  }
  return { key: 'deleteFailed', tone: 'problem', refresh: false };
}

export interface OverrideListProps {
  readonly source: OnCallSource;
  readonly scheduleId: string;
  /** Undefined while loading. */
  readonly rows: readonly OverrideRow[] | undefined;
  readonly failed: boolean;
  readonly onRetry: () => void;
  /** The screen clock: an override whose end is not after it has ended and cannot be deleted. */
  readonly now: number;
  /** schedules.manage: engineer and above without an environment limit (the same gate as assigning an override). */
  readonly canEdit: boolean;
  readonly nameOf: (id: string) => string;
  /** The period of an override, already translated. */
  readonly periodOf: (row: OverrideRow) => string;
  /** Reads the data of the screen again. */
  readonly onChanged: () => void;
}

/**
 * The overrides of the shown days (`GET .../overrides`, the only answer that carries their ids) and, for an editor, Delete on those that
 * have not ended (T-367). Delete asks first; the outcome is said in the card, and the focus goes to its heading (the row may be gone).
 * Not in the R1 mockup: quiet grey text, the accent only for a refusal.
 */
export function OverrideList({ source, scheduleId, rows, failed, onRetry, now, canEdit, nameOf, periodOf, onChanged }: OverrideListProps) {
  const t = messages.useT();
  const [target, setTarget] = useState<OverrideRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ readonly key: MessageKey; readonly tone: 'note' | 'problem' } | null>(null);
  const headingRef = useRef<HTMLSpanElement>(null);
  // After the dialog closed (its own effect gives the focus back to the opener, a row that may be gone after the refresh): the heading
  // of the card, where the outcome is said. A parent effect runs after the effects of the dialog inside it.
  const [done, setDone] = useState(0);

  const remove = async (row: OverrideRow): Promise<void> => {
    setBusy(true);
    setOutcome(null);
    try {
      await source.deleteOverride(scheduleId, row.id);
      setOutcome({ key: 'deleteDone', tone: 'note' });
      onChanged();
    } catch (error) {
      const o = deleteOutcomeOf(error);
      if (o.refresh) onChanged();
      setOutcome({ key: o.key, tone: o.tone });
    } finally {
      setBusy(false);
      setTarget(null);
      setDone((n) => n + 1);
    }
  };
  useEffect(() => {
    if (done > 0) headingRef.current?.focus();
  }, [done]);

  const note = outcome?.tone === 'note' ? outcome.key : null;

  let body;
  if (failed) {
    body = (
      <div className="oncall-vacations-state">
        <span role="alert" className="oncall-problem">{t('overridesFailed')}</span>
        <Button variant="ghost" aria-label={t('overridesRetryLabel')} onClick={onRetry}>{t('vacationsRetry')}</Button>
      </div>
    );
  } else if (rows === undefined) body = <span role="status" className="oncall-quiet">{t('overridesLoading')}</span>;
  else if (rows.length === 0) body = <span className="oncall-quiet">{t('overridesNone')}</span>;
  else {
    body = (
      <ul className="oncall-overrides" aria-label={t('overridesLabel')}>
        {rows.map((o) => {
          const name = nameOf(o.userId);
          const period = periodOf(o);
          const ended = !(o.endsAt > now);
          return (
            <li key={o.id} className="oncall-override">
              <span>
                {t('overrideItem', { name, period })}
                {o.kind === 'swap' && <span className="oncall-quiet"> · {t('overrideSwapNote')}</span>}
                {ended && <span className="oncall-quiet"> · {t('overrideEndedNote')}</span>}
              </span>
              {canEdit && !ended && (
                <Button variant="ghost" aria-label={t('deleteOverrideLabel', { name, period })} disabled={busy} onClick={() => { setOutcome(null); setTarget(o); }}>
                  {t('deleteOverride')}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <section className="oncall-card oncall-card-wide" aria-label={t('layerOverrides')}>
      <span className="oncall-kicker" tabIndex={-1} ref={headingRef}>{t('layerOverrides')}</span>
      {body}
      {/* the live region of a note is always mounted (a region that appears with its text is often not read); empty, it takes no room */}
      <p role="status" className={note === null ? 'dz-sr-only' : 'oncall-quiet'}>{note === null ? '' : t(note)}</p>
      {outcome?.tone === 'problem' && <p role="alert" className="oncall-problem">{t(outcome.key)}</p>}
      <Dialog
        open={target !== null}
        onClose={() => { if (!busy) setTarget(null); }}
        role="alertdialog"
        title={t('deleteTitle')}
        actions={
          <>
            <Button variant="ghost" disabled={busy} onClick={() => { setTarget(null); }}>{t('cancel')}</Button>
            <Button variant="primary" loading={busy} onClick={() => { if (target !== null) void remove(target); }}>{t('deleteConfirm')}</Button>
          </>
        }
      >
        {target !== null && <DialogText>{t('deleteText', { name: nameOf(target.userId), period: periodOf(target) })}</DialogText>}
      </Dialog>
    </section>
  );
}
