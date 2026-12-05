import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { ArrowFatLineUp } from '@phosphor-icons/react/dist/ssr/ArrowFatLineUp';
import { useEffect, useId, useRef, useState } from 'react';
import { useFormat } from '../../app/public';
import type { IncidentRecord } from './contract';
import { useNow } from './clock';
import { messages } from './messages';
import { clockText, secondsUntil } from './text';

export interface EscalationCardProps {
  readonly incident: IncidentRecord;
  /** Called ONCE when the countdown reaches zero: the server escalates, the screen only re-reads (source.ts, item 8). */
  readonly onDue: () => void;
  /** The escalate button that lives in this card on a phone (the wide layout keeps it in the header). */
  /** The viewer may escalate by hand; false (a viewer, a limited member out of scope) makes the hint of a cancelled escalation neutral. Default true. */
  readonly canEscalate?: boolean;
  readonly escalate?: { readonly onClick: () => void; readonly busy: boolean } | undefined;
}

/**
 * The countdown to `escalate_at` of a triggered incident (prototype 1, "Эскалация"). It re-renders itself once a second; the page does not.
 * Accessibility: the number is a `role="timer"` (not live: it is never announced every second). What a screen reader gets is the
 * fixed time ("next level at 03:17") and ONE polite message when the time runs out.
 */
export function EscalationCard({ incident, onDue, escalate, canEscalate = true }: EscalationCardProps) {
  const t = messages.useT();
  const f = useFormat();
  const labelId = useId();
  const triggered = incident.status === 'triggered';
  const at = triggered ? incident.escalate_at : null;
  // the clock ticks only while a countdown is on screen
  const now = useNow(1000, at !== null);
  const remaining = at === null ? null : secondsUntil(at, now);
  const due = remaining !== null && remaining <= 0;
  const [announced, setAnnounced] = useState<string | null>(null);
  const fired = useRef<string | null>(null);

  useEffect(() => {
    // one re-read per deadline, however many times the card re-renders; a new deadline (a later level) arms it again
    if (!due || at === null || fired.current === at) return;
    fired.current = at;
    setAnnounced(at);
    onDue();
  }, [due, at, onDue]);

  let main: string;
  let hint: string;
  let tick = false;
  if (incident.status === 'acknowledged') { main = t('escCancelled'); hint = t(canEscalate ? 'escCancelledHint' : 'escCancelledHintPlain'); }
  else if (incident.status === 'resolved') { main = t('escStopped'); hint = t('escStoppedHint'); }
  else if (!triggered) { main = t('escUnknown'); hint = ''; }
  else if (remaining === null) { main = t('escNone'); hint = incident.escalated ? t('escEscalated') : t('escNoneHint'); }
  else if (due) { main = t('escDue'); hint = t('escDueHint'); }
  else { main = t('escIn', { time: clockText(remaining) }); hint = incident.escalated ? t('escEscalated') : t('escHint'); tick = true; }

  const absolute = at !== null && !due && remaining !== null ? f.time(at) : null;

  return (
    <Card kicker={<span id={labelId}>{t('escTitle')}</span>} aria-labelledby={labelId} problem={tick} className="inc-card">
      <div className="inc-esc">
        {tick ? <span role="timer" aria-labelledby={labelId} className="inc-esc-main">{main}</span> : <span className="inc-esc-main">{main}</span>}
        {absolute !== null && at !== null && <time dateTime={at} className="inc-quiet">{t('escAt', { time: absolute })}</time>}
        {hint !== '' && <span className="inc-quiet">{hint}</span>}
        {incident.escalation_level > 0 && <span className="inc-quiet">{t('escLevel', { level: incident.escalation_level })}</span>}
        <span role="status" className="dz-sr-only">{due && at !== null && announced === at ? t('escDueStatus') : ''}</span>
        {escalate !== undefined && (
          <Button variant="secondary" icon={<ArrowFatLineUp size={16} aria-hidden="true" />} loading={escalate.busy} onClick={escalate.onClick}>{t('actEscalateNow')}</Button>
        )}
      </div>
    </Card>
  );
}
