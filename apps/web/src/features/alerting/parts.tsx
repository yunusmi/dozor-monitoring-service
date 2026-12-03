import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useBlocker } from '@tanstack/react-router';
import { useRef, type ReactNode } from 'react';
import { messages } from './messages';
import type { SaveProblem } from './problems';
import './alerting.css';

type Blocker = ReturnType<typeof useBlocker<never, true>>;

/**
 * Dirty state: leaving the screen (a link, back, a reload or closing the tab) with unsaved changes asks first. The reload and the tab are
 * the browser's own question (`beforeunload`); in-app navigation is the dialog below. `dirty` is read at the moment of leaving.
 */
export function useLeaveGuard(dirty: boolean): Blocker {
  const now = useRef(dirty);
  now.current = dirty;
  return useBlocker({ shouldBlockFn: () => now.current, enableBeforeUnload: () => now.current, withResolver: true }) as unknown as Blocker;
}

export function LeaveDialog({ blocker }: { blocker: Blocker }) {
  const t = messages.useT();
  const stay = useRef<HTMLButtonElement>(null);
  const blocked = blocker.status === 'blocked';
  return (
    <Dialog
      open={blocked}
      role="alertdialog"
      title={t('leaveTitle')}
      initialFocus={stay}
      onClose={() => { if (blocked) blocker.reset(); }}
      actions={
        <>
          <Button ref={stay} variant="secondary" onClick={() => { if (blocked) blocker.reset(); }}>{t('leaveStay')}</Button>
          <Button variant="ghost" onClick={() => { if (blocked) blocker.proceed(); }}>{t('leaveGo')}</Button>
        </>
      }
    >
      <DialogText>{t('leaveText')}</DialogText>
    </Dialog>
  );
}

export interface SaveBarProps {
  dirty: boolean;
  /** Why saving is blocked (shown next to the button and tied to it); null = it may be saved. */
  blockedReason: string | null;
  saving: boolean;
  onSave: () => void;
  onDiscard: () => void;
  /** Id of the element that explains a blocked save. */
  reasonId: string;
}

/** Save and discard. "Save" is off while nothing changed or while the data is invalid; the reason is text, not only colour. */
export function SaveBar({ dirty, blockedReason, saving, onSave, onDiscard, reasonId }: SaveBarProps) {
  const t = messages.useT();
  const blocked = blockedReason !== null;
  return (
    <div className="al-savebar">
      <span id={reasonId} className={blocked && dirty ? 'al-save-note al-save-note-problem' : 'al-save-note'} role="status">
        {blocked && dirty ? blockedReason : dirty ? t('unsaved') : ''}
      </span>
      <Button variant="ghost" disabled={!dirty || saving} onClick={onDiscard}>{t('discard')}</Button>
      <Button variant="primary" loading={saving} disabled={!dirty || blocked} aria-describedby={blocked && dirty ? reasonId : undefined} onClick={onSave}>
        {saving ? t('saving') : t('save')}
      </Button>
    </div>
  );
}

export function LoadError({ onRetry }: { onRetry: () => void }) {
  const t = messages.useT();
  return (
    <Banner tone="notice" icon={<Warning size={20} />} title={t('errorTitle')} announce="assertive" action={<Button variant="ghost" onClick={onRetry}>{t('retry')}</Button>}>
      {t('errorText')}
    </Banner>
  );
}

export function Loading() {
  const t = messages.useT();
  return <p className="al-quiet" role="status" aria-busy="true">{t('loading')}</p>;
}

export function SaveFailure({ problem }: { problem: SaveProblem }) {
  const t = messages.useT();
  const unknown = problem.kind === 'unknown';
  return (
    <Banner tone="notice" icon={<Warning size={20} />} title={unknown ? t('maybeSavedTitle') : t('saveFailedTitle')} announce="assertive">
      {unknown ? t('maybeSavedText') : problem.kind === 'forbidden' ? t('forbiddenText') : t('saveFailedText')}
    </Banner>
  );
}

export function PageHead({ title, lead, children }: { title: string; lead: string; children?: ReactNode }) {
  return (
    <header className="al-head">
      <div className="al-head-text">
        <h1 className="al-heading">{title}</h1>
        <p className="al-quiet">{lead}</p>
      </div>
      {children}
    </header>
  );
}
