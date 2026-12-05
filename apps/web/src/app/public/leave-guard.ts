import { useBlocker } from '@tanstack/react-router';
import { useRef } from 'react';

/**
 * Dirty state: leaving the screen (a link, back, a reload or closing the tab) with unsaved changes asks first. The reload and the tab are
 * the browser's own question (`beforeunload`); in-app navigation is the dialog the screen shows from the returned blocker.
 * `dirty` is read at the moment of leaving.
 */
export function useLeaveGuard(dirty: boolean) {
  const now = useRef(dirty);
  now.current = dirty;
  return useBlocker({ shouldBlockFn: () => now.current, enableBeforeUnload: () => now.current, withResolver: true });
}
