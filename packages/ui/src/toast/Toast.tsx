import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle } from '@phosphor-icons/react/dist/ssr/CheckCircle';
import { ALWAYS_ACTIVE, useIsClient } from '../internal/ModalSurface';
import './toast.css';

/** The mockups clear the toast after 2.4 s (prototype 2). */
export const TOAST_DURATION_MS = 2400;
/** How many toasts may be on the screen at once; a newer one pushes the oldest out. */
export const TOAST_MAX_VISIBLE = 3;

export interface ToastApi {
  /** Shows a message at the bottom centre for 2.4 s. A second message does not replace the first: both stay, each for its own time. */
  show: (message: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export interface ToastProviderProps {
  children: ReactNode;
  durationMs?: number;
  maxVisible?: number;
}

interface Item {
  id: number;
  text: string;
}

export function ToastProvider({ children, durationMs = TOAST_DURATION_MS, maxVisible = TOAST_MAX_VISIBLE }: ToastProviderProps) {
  const isClient = useIsClient();
  const [items, setItems] = useState<Item[]>([]);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const counter = useRef(0);
  // a bad duration or limit (NaN, negative, 0) falls back to the documented one instead of leaving a toast forever or showing none
  const ms = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : TOAST_DURATION_MS;
  const max = Number.isInteger(maxVisible) && maxVisible > 0 ? maxVisible : TOAST_MAX_VISIBLE;

  const show = useCallback(
    (text: string): void => {
      if (text === '') return;
      counter.current += 1;
      const id = counter.current;
      setItems((prev) => [...prev, { id, text }].slice(-max));
      const timer = setTimeout(() => {
        timers.current.delete(timer);
        setItems((prev) => prev.filter((i) => i.id !== id));
      }, ms);
      timers.current.add(timer);
    },
    [ms, max],
  );

  useEffect(() => {
    const all = timers.current;
    return () => {
      for (const t of all) clearTimeout(t);
      all.clear();
    };
  }, []);
  const api = useMemo<ToastApi>(() => ({ show }), [show]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      {/* A portal to <body>, marked to stay active while a modal makes the rest of the page inert, and present before the first
          message (a live region that appears together with its text is not announced). */}
      {isClient &&
        createPortal(
          <div className="dz-toast-region" role="status" aria-live="polite" aria-atomic="false" {...{ [ALWAYS_ACTIVE]: '' }}>
            {items.map((item) => (
              <div key={item.id} className="dz-toast">
                <span className="dz-toast-icon" aria-hidden="true"><CheckCircle size={16} /></span>
                {item.text}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (!api) throw new Error('useToast must be used inside <ToastProvider>');
  return api;
}
