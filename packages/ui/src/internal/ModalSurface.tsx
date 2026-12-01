import { useEffect, useRef, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

const noopSubscribe = (): (() => void) => () => undefined;
/** false on the server and during hydration, true afterwards: portals are never created on the server. */
export function useIsClient(): boolean {
  return useSyncExternalStore(noopSubscribe, () => true, () => false);
}

export function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE));
}

export interface ModalSurfaceProps {
  open: boolean;
  onClose: () => void;
  backdropClassName: string;
  panelClassName: string;
  /** Extra data attribute value for the CSS (side of a drawer). */
  side?: string;
  role: 'dialog' | 'alertdialog';
  labelledBy: string;
  describedBy?: string;
  /** Click on the backdrop closes. */
  dismissOnBackdrop?: boolean;
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}

/**
 * Shared engine of Dialog and Drawer: portal to <body>, aria-modal, Escape closes, Tab/Shift+Tab are trapped,
 * focus moves in on open and returns to the opener on close, background scroll is locked while open.
 */
export function ModalSurface({
  open, onClose, backdropClassName, panelClassName, side, role, labelledBy, describedBy, dismissOnBackdrop = true, initialFocus, children,
}: ModalSurfaceProps) {
  const isClient = useIsClient();
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const visible = open && isClient;

  useEffect(() => {
    if (!visible) return undefined;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    const first = initialFocus?.current ?? (panel ? focusableIn(panel)[0] : undefined) ?? panel;
    first?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
      if (opener?.isConnected === true) opener.focus();
    };
  }, [visible, initialFocus]);

  if (!visible) return null;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onCloseRef.current();
      return;
    }
    if (e.key !== 'Tab') return;
    const panel = panelRef.current;
    if (!panel) return;
    const items = focusableIn(panel);
    const firstEl = items[0];
    const lastEl = items[items.length - 1];
    if (!firstEl || !lastEl) {
      e.preventDefault();
      panel.focus();
      return;
    }
    const active = document.activeElement;
    if (e.shiftKey && (active === firstEl || active === panel || !panel.contains(active))) {
      e.preventDefault();
      lastEl.focus();
    } else if (!e.shiftKey && (active === lastEl || !panel.contains(active))) {
      e.preventDefault();
      firstEl.focus();
    }
  };

  return createPortal(
    <div
      className={backdropClassName}
      data-side={side}
      onKeyDown={onKeyDown}
      onClick={(e) => {
        if (dismissOnBackdrop && e.target === e.currentTarget) onCloseRef.current();
      }}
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
