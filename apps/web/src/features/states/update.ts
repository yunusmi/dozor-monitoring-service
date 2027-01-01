// After a release the files of the old version are gone: a screen that is still open asks for a chunk that no longer exists. ERRORS.md
// "update": catch it (the route import and `vite:preloadError`), reload ONCE by ourselves when no unsaved form is on screen, and show the
// update page the second time. Without the guard a missing file would reload the page forever.

/** A route could not load its code because the version changed: the router's error page shows "Вышла новая версия". */
export class UpdateRequiredError extends Error {
  constructor(cause?: unknown) {
    super('a newer version of Dozor is out', cause === undefined ? undefined : { cause });
    this.name = 'UpdateRequiredError';
  }
}

// What the browsers and Vite say when a module or its CSS cannot be fetched (Chrome, Firefox, Safari, Vite's preload helper).
const CHUNK_MESSAGE = /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|Loading (CSS )?chunk .* failed/i;

export function isChunkLoadError(error: unknown): boolean {
  if (error instanceof UpdateRequiredError) return true;
  return error instanceof Error && (error.name === 'ChunkLoadError' || CHUNK_MESSAGE.test(error.message));
}

/** When the one reload happened (sessionStorage: per tab, survives the reload). */
export const RELOAD_KEY = 'dozor.update-reload';
/** A second failure within this time is the same release: no second reload, the page is shown. */
export const RELOAD_WINDOW_MS = 10 * 60 * 1000;

let reloading = false;

interface Blocker {
  readonly enableBeforeUnload?: boolean | (() => boolean);
}

/**
 * Is an unsaved form on screen? The screens mark unsaved input with the router's leave guard (app/public useLeaveGuard), which asks
 * before the tab is reloaded or closed; a field the person is typing into counts too.
 */
export function hasUnsavedForm(history?: { _getBlockers?: () => readonly Blocker[] } | null): boolean {
  // the router history keeps the blockers of useBlocker (TanStack history `_getBlockers`)
  const blockers = history?._getBlockers?.() ?? [];
  if (blockers.some((b) => (typeof b.enableBeforeUnload === 'function' ? b.enableBeforeUnload() : b.enableBeforeUnload === true))) return true;
  const active = typeof document === 'undefined' ? null : document.activeElement;
  if (active === null) return false;
  if (active instanceof HTMLTextAreaElement) return active.value !== '';
  if (active instanceof HTMLInputElement) return !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file'].includes(active.type) && active.value !== '';
  return active instanceof HTMLElement && active.isContentEditable === true;
}

export interface ReloadOnceOptions {
  dirty: boolean;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  reload?: () => void;
  online?: boolean;
  now?: number;
}

/**
 * Reloads the page once per release. Returns true when the reload has started (the caller waits for it), false when the update page must
 * be shown instead: an unsaved form (it would be lost), no network (the browser would show its own error instead of Dozor), a reload
 * already done a moment ago, or no storage to remember it in (without memory a reload could repeat forever).
 */
export function reloadOnce({ dirty, storage, reload, online, now = Date.now() }: ReloadOnceOptions): boolean {
  if (reloading) return true;
  if (dirty || (online ?? navigator.onLine) === false) return false;
  try {
    const store = storage === undefined ? window.sessionStorage : storage;
    if (store === null) return false;
    const before = Number(store.getItem(RELOAD_KEY) ?? '0');
    if (before > 0 && now - before >= 0 && now - before < RELOAD_WINDOW_MS) return false;
    store.setItem(RELOAD_KEY, String(now));
  } catch {
    return false;
  }
  reloading = true;
  (reload ?? (() => { window.location.reload(); }))();
  return true;
}

/** Tests: forget that a reload has started. */
export function resetReloadState(): void {
  reloading = false;
}

/**
 * Wraps the import of a route screen: a missing chunk reloads once (the promise then never settles, the page is going away), otherwise
 * it becomes UpdateRequiredError for the router's error page. Other failures pass unchanged.
 */
export function guardImport<T>(importer: () => Promise<T>, isDirty: () => boolean): () => Promise<T> {
  return () =>
    importer().catch((error: unknown) => {
      if (!isChunkLoadError(error)) throw error;
      if (reloadOnce({ dirty: isDirty() })) return new Promise<T>(() => undefined);
      throw new UpdateRequiredError(error);
    });
}
