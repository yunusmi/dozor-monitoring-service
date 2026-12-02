import { useEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { lockScroll } from './scrollLock';
import { tabbables } from './tabbable';

const noopSubscribe = (): (() => void) => () => undefined;
/** false on the server and during hydration, true afterwards: portals are never created on the server. */
export function useIsClient(): boolean {
  return useSyncExternalStore(noopSubscribe, () => true, () => false);
}

/** Elements of <body> with this attribute stay active (not inert) while a modal is open: the toast live region. */
export const ALWAYS_ACTIVE = 'data-dz-always-active';

interface Entry {
  panel: () => HTMLElement | null;
  close: () => void;
  /**
   * The order in which the modals were OPENED, taken while rendering: React renders a parent before its children, so a nested modal
   * gets a later ticket than the one it sits in, a modal opened later (in any React root) a later one still. Effects run children
   * first, so the order of the effects must not be used for this.
   */
  ticket: number;
  lastFocused: HTMLElement | null;
}

// ---- one stack for all modals, of every React root: only the top one is interactive ----------------------------------------
const stack: Entry[] = [];
const touched = new Map<HTMLElement, boolean>(); // element -> had `inert` before we touched it
let ticketCounter = 0;
let observer: MutationObserver | null = null;

function live(): Entry[] {
  // an entry whose panel is gone (closed in the same commit as another one) must not count: it would make every sibling inert
  return stack.filter((e) => e.panel()?.isConnected === true);
}

/** The modal that is on top: the one opened last (highest ticket), in whatever React tree or root it lives. */
function topEntry(): Entry | undefined {
  let best: Entry | undefined;
  for (const e of live()) if (best === undefined || e.ticket > best.ticket) best = e;
  return best;
}

function syncInert(): void {
  const top = topEntry();
  const root = top?.panel()?.parentElement ?? null;
  for (const el of Array.from(touched.keys())) if (!el.isConnected) touched.delete(el);
  for (const child of Array.from(document.body.children)) {
    if (!(child instanceof HTMLElement)) continue;
    const keepActive = child === root || child.hasAttribute(ALWAYS_ACTIVE);
    if (top === undefined || keepActive) {
      if (touched.has(child)) {
        if (touched.get(child) !== true) child.removeAttribute('inert');
        touched.delete(child);
      }
    } else if (!touched.has(child)) {
      touched.set(child, child.hasAttribute('inert'));
      child.setAttribute('inert', '');
    }
  }
}

function topPanel(): HTMLElement | null {
  return topEntry()?.panel() ?? null;
}

function moveFocusIn(panel: HTMLElement, last: boolean): void {
  const items = tabbables(panel);
  const target = (last ? items[items.length - 1] : items[0]) ?? panel;
  target.focus();
}

/** Back to where the user was (the last focused element of the dialog), else the first stop. */
function restoreFocus(entry: Entry, panel: HTMLElement): void {
  const was = entry.lastFocused;
  if (was !== null && was.isConnected && panel.contains(was) && tabbables(panel).includes(was)) was.focus();
  else moveFocusIn(panel, false);
}

function onDocumentKeyDown(e: KeyboardEvent): void {
  const panel = topPanel();
  if (!panel || e.isComposing || e.key === 'Process') return;
  const inside = e.target instanceof Node && panel.contains(e.target);
  if (e.key === 'Escape') {
    // inside the panel the React handler decides (a menu or a tooltip consumes the key with preventDefault); from anywhere else we close
    if (!inside && !e.defaultPrevented) topEntry()?.close();
    return;
  }
  if (e.key !== 'Tab') return;
  const items = tabbables(panel);
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (!first || !last) {
    e.preventDefault();
    panel.focus();
  } else if (!(active instanceof HTMLElement) || !panel.contains(active) || active === panel) {
    e.preventDefault(); // focus fell to <body> or left the dialog, or sits on the panel itself
    moveFocusIn(panel, e.shiftKey);
  } else if (!items.includes(active)) {
    // focus sits on something that is no tab stop any more (a control that disabled itself, tabindex=-1): continue from its place
    e.preventDefault();
    const after = items.find((i) => (active.compareDocumentPosition(i) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
    const before = [...items].reverse().find((i) => (active.compareDocumentPosition(i) & Node.DOCUMENT_POSITION_PRECEDING) !== 0);
    (e.shiftKey ? (before ?? last) : (after ?? first)).focus();
  } else if (e.shiftKey && active === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

function onDocumentFocusIn(e: FocusEvent): void {
  const top = topEntry();
  const panel = top?.panel();
  if (top && panel && e.target instanceof Node && !panel.contains(e.target)) restoreFocus(top, panel);
}

function onDocumentFocusOut(e: FocusEvent): void {
  const top = topEntry();
  const panel = top?.panel();
  if (!top || !panel || e.relatedTarget !== null) return;
  // focus went nowhere (the focused control disabled itself or was removed, or a click on the backdrop): bring it back unless it moved on
  setTimeout(() => {
    const now = topEntry();
    const p = now?.panel();
    if (now && p && now === top && !p.contains(document.activeElement)) restoreFocus(now, p);
  }, 0);
}

function install(): void {
  document.addEventListener('keydown', onDocumentKeyDown, true);
  document.addEventListener('focusin', onDocumentFocusIn, true);
  document.addEventListener('focusout', onDocumentFocusOut, true);
  // elements added to <body> while a modal is open (another portal, an app overlay) become inert too
  observer = new MutationObserver(syncInert);
  observer.observe(document.body, { childList: true });
}

function uninstall(): void {
  document.removeEventListener('keydown', onDocumentKeyDown, true);
  document.removeEventListener('focusin', onDocumentFocusIn, true);
  document.removeEventListener('focusout', onDocumentFocusOut, true);
  observer?.disconnect();
  observer = null;
}

/**
 * Stops React's own propagation through the portal (the React ancestors that render the dialog must not see its events) WITHOUT
 * stopping the native event: native stopPropagation would hide every event of the dialog from document-level listeners (a Ctrl+K
 * shortcut, outside-click handlers, analytics). React checks isPropagationStopped() before each handler it calls.
 */
function stop(e: SyntheticEvent): void {
  e.isPropagationStopped = () => true;
}

export interface ModalSurfaceProps {
  open: boolean;
  onClose: () => void;
  backdropClassName: string;
  panelClassName: string;
  /** Data attribute for the CSS (side of a drawer). */
  side?: string;
  role: 'dialog' | 'alertdialog';
  labelledBy: string;
  describedBy?: string;
  /** A press and release on the backdrop closes. */
  dismissOnBackdrop?: boolean;
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}

/**
 * Shared engine of Dialog and Drawer: a portal to <body> (client only), aria-modal, the rest of the page is inert, Tab is trapped (and
 * focus is pulled back if it ever lands outside), Escape closes from anywhere, focus returns to the opener, the body scroll is locked
 * by one shared counter, and React events do not bubble out of the portal into the components that render the dialog.
 */
export function ModalSurface({
  open, onClose, backdropClassName, panelClassName, side, role, labelledBy, describedBy, dismissOnBackdrop = true, initialFocus, children,
}: ModalSurfaceProps) {
  const isClient = useIsClient();
  const panelRef = useRef<HTMLDivElement>(null);
  const entryRef = useRef<Entry | null>(null);
  const onCloseRef = useRef(onClose);
  const initialFocusRef = useRef(initialFocus);
  const pressedOnBackdrop = useRef(false);
  onCloseRef.current = onClose;
  initialFocusRef.current = initialFocus;
  const visible = open && isClient;
  // the ticket is taken in the render in which the modal first shows, and dropped when it hides
  const ticketRef = useRef(0);
  if (!visible) ticketRef.current = 0;
  else if (ticketRef.current === 0) {
    ticketCounter += 1;
    ticketRef.current = ticketCounter;
  }

  useEffect(() => {
    if (!visible) return undefined;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const entry: Entry = {
      panel: () => panelRef.current,
      close: () => { onCloseRef.current(); },
      ticket: ticketRef.current,
      lastFocused: null,
    };
    entryRef.current = entry;
    if (stack.length === 0) install();
    stack.push(entry);
    const panel = panelRef.current;
    const root = panel?.parentElement;
    // paint order follows DOM order: the modal that is on top must also be the last child of <body>
    if (root && topEntry() === entry && document.body.lastElementChild !== root && document.body.lastElementChild?.hasAttribute(ALWAYS_ACTIVE) !== true) {
      document.body.append(root);
    }
    syncInert();
    const unlock = lockScroll();
    const wanted = initialFocusRef.current?.current;
    if (wanted && panel?.contains(wanted) === true) wanted.focus();
    else if (panel) moveFocusIn(panel, false);
    return () => {
      const at = stack.indexOf(entry);
      if (at !== -1) stack.splice(at, 1);
      if (stack.length === 0) uninstall();
      syncInert(); // before the focus moves back: an inert opener cannot take focus
      unlock();
      entryRef.current = null;
      if (opener?.isConnected === true) opener.focus();
    };
  }, [visible]);

  if (!visible) return null;

  return createPortal(
    <div
      className={backdropClassName}
      data-side={side}
      onMouseDown={(e) => {
        pressedOnBackdrop.current = e.target === e.currentTarget;
        stop(e);
      }}
      onClick={(e) => {
        // a drag that starts inside the panel and ends on the backdrop is not a click on the backdrop
        if (dismissOnBackdrop && e.target === e.currentTarget && pressedOnBackdrop.current) onCloseRef.current();
        pressedOnBackdrop.current = false;
        stop(e);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing) onCloseRef.current();
        stop(e);
      }}
      onKeyUp={stop}
      onMouseUp={stop}
      onPointerDown={stop}
      onPointerUp={stop}
      onDoubleClick={stop}
      onContextMenu={stop}
      onChange={stop}
      onInput={stop}
      onSubmit={stop}
      onFocus={(e) => {
        if (entryRef.current && e.target instanceof HTMLElement && panelRef.current?.contains(e.target) === true) entryRef.current.lastFocused = e.target;
        stop(e);
      }}
      onBlur={stop}
      onTouchStart={stop}
      onTouchEnd={stop}
    >
      <div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        tabIndex={-1}
        data-side={side}
        className={panelClassName}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
