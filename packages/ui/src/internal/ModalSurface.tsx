import { createContext, useContext, useEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject, type SyntheticEvent } from 'react';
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
  /** 1 for a modal rendered outside any other, +1 for one rendered inside another (React tree, not DOM). */
  depth: number;
}

const DepthContext = createContext(0);

// ---- one stack for all modals: only the top one is interactive ------------------------------------------------------------
const stack: Entry[] = [];
const touched = new Map<HTMLElement, boolean>(); // element -> had `inert` before we touched it

/** The innermost modal; among modals of equal depth (siblings) the one opened last. Effects run children first, so order alone is not enough. */
function topEntry(): Entry | undefined {
  let best: Entry | undefined;
  for (const e of stack) if (best === undefined || e.depth >= best.depth) best = e;
  return best;
}

function syncInert(): void {
  const top = topEntry();
  const root = top?.panel()?.parentElement ?? null;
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

function onDocumentKeyDown(e: KeyboardEvent): void {
  const panel = topPanel();
  if (!panel || e.isComposing || e.key === 'Process') return;
  const inside = e.target instanceof Node && panel.contains(e.target);
  if (e.key === 'Escape') {
    // inside the panel the React handler decides (a menu or a tooltip may consume the key); from anywhere else we close
    if (!inside) topEntry()?.close();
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
  const panel = topPanel();
  if (panel && e.target instanceof Node && !panel.contains(e.target)) moveFocusIn(panel, false);
}

function onDocumentFocusOut(e: FocusEvent): void {
  const panel = topPanel();
  if (!panel || e.relatedTarget !== null) return;
  // focus went nowhere (the focused control disabled itself or was removed): bring it back unless it has moved on
  setTimeout(() => {
    const current = topPanel();
    if (current && current === panel && !panel.contains(document.activeElement)) moveFocusIn(panel, false);
  }, 0);
}

function install(): void {
  document.addEventListener('keydown', onDocumentKeyDown, true);
  document.addEventListener('focusin', onDocumentFocusIn, true);
  document.addEventListener('focusout', onDocumentFocusOut, true);
}

function uninstall(): void {
  document.removeEventListener('keydown', onDocumentKeyDown, true);
  document.removeEventListener('focusin', onDocumentFocusIn, true);
  document.removeEventListener('focusout', onDocumentFocusOut, true);
}

function stop(e: SyntheticEvent): void {
  e.stopPropagation();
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
  const onCloseRef = useRef(onClose);
  const initialFocusRef = useRef(initialFocus);
  const pressedOnBackdrop = useRef(false);
  onCloseRef.current = onClose;
  initialFocusRef.current = initialFocus;
  const depth = useContext(DepthContext) + 1;
  const visible = open && isClient;

  useEffect(() => {
    if (!visible) return undefined;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const entry: Entry = { panel: () => panelRef.current, close: () => { onCloseRef.current(); }, depth };
    if (stack.length === 0) install();
    stack.push(entry);
    syncInert();
    const unlock = lockScroll();
    const panel = panelRef.current;
    const wanted = initialFocusRef.current?.current;
    if (wanted && panel?.contains(wanted) === true) wanted.focus();
    else if (panel) moveFocusIn(panel, false);
    return () => {
      stack.splice(stack.indexOf(entry), 1);
      if (stack.length === 0) uninstall();
      syncInert();
      unlock();
      if (opener?.isConnected === true) opener.focus();
    };
  }, [visible, depth]);

  if (!visible) return null;

  return createPortal(
    <div
      className={backdropClassName}
      data-side={side}
      onMouseDown={(e) => {
        pressedOnBackdrop.current = e.target === e.currentTarget;
        e.stopPropagation();
      }}
      onClick={(e) => {
        // a drag that starts inside the panel and ends on the backdrop is not a click on the backdrop
        if (dismissOnBackdrop && e.target === e.currentTarget && pressedOnBackdrop.current) onCloseRef.current();
        pressedOnBackdrop.current = false;
        e.stopPropagation();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing) onCloseRef.current();
        e.stopPropagation();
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
      onFocus={stop}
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
        <DepthContext.Provider value={depth}>{children}</DepthContext.Provider>
      </div>
    </div>,
    document.body,
  );
}
