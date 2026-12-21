// A short message for the screen an action leaves to (T-389): a deleted service or check closes its own screen, so the screen the person
// lands on says what happened, in its polite status line. In memory only, per company and per target screen, taken once, and only
// while it is fresh: a navigation that never arrived does not surface the message on some later visit.
import { useEffect, useState } from 'react';
import { useSession } from '../../app/public';

/** The screens that take a notice: the list of services (S2), one service (S3), the list of all checks (G1). */
export type NoticeTarget = { readonly kind: 'services' } | { readonly kind: 'service'; readonly id: string } | { readonly kind: 'checks' };

/** How long a notice waits for its screen. */
export const NOTICE_TTL_MS = 10_000;

const pending = new Map<string, { readonly text: string; readonly at: number }>();

const keyOf = (orgId: string, target: NoticeTarget): string => `${orgId}|${target.kind}|${target.kind === 'service' ? target.id : ''}`;

export function leaveNotice(orgId: string, target: NoticeTarget, text: string, now: number = Date.now()): void {
  pending.set(keyOf(orgId, target), { text, at: now });
}

/** The notice left for this screen, once; null when there is none or it is stale. */
export function takeNotice(orgId: string, target: NoticeTarget, now: number = Date.now()): string | null {
  const key = keyOf(orgId, target);
  const found = pending.get(key);
  pending.delete(key);
  return found === undefined || now - found.at > NOTICE_TTL_MS || now < found.at ? null : found.text;
}

/**
 * The status line of a screen: the notice left for it is put in after the first render, so the live region that is already on the page
 * announces it. `set` writes the line (a later action of the same screen).
 */
export function useNotice(target: NoticeTarget): [string, (text: string) => void] {
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const [text, setText] = useState('');
  const kind = target.kind;
  const id = target.kind === 'service' ? target.id : '';
  useEffect(() => {
    const left = takeNotice(orgId, kind === 'service' ? { kind, id } : { kind });
    // a second run of the effect (strict mode) finds nothing and leaves the line as it is
    if (left !== null) setText(left);
  }, [orgId, kind, id]);
  return [text, setText];
}
