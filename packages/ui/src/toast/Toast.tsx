import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import './toast.css';

/** The mockups clear the toast after 2.4 s (prototype 2). */
export const TOAST_DURATION_MS = 2400;

export interface ToastApi {
  /** Shows a message at the bottom centre; a new message replaces the current one and restarts the timer. */
  show: (message: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export interface ToastProviderProps {
  children: ReactNode;
  durationMs?: number;
}

export function ToastProvider({ children, durationMs = TOAST_DURATION_MS }: ToastProviderProps) {
  const [message, setMessage] = useState<{ text: string; key: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const counter = useRef(0);
  // a bad duration (NaN, negative, 0) falls back to the documented one instead of leaving the toast forever
  const ms = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : TOAST_DURATION_MS;

  const show = useCallback(
    (text: string): void => {
      if (text === '') return;
      clearTimeout(timer.current);
      counter.current += 1;
      setMessage({ text, key: counter.current });
      timer.current = setTimeout(() => { setMessage(null); }, ms);
    },
    [ms],
  );

  useEffect(() => () => { clearTimeout(timer.current); }, []);
  const api = useMemo<ToastApi>(() => ({ show }), [show]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      {/* the live region exists before the first message, otherwise screen readers miss it */}
      <div className="dz-toast-region" role="status" aria-live="polite" aria-atomic="true">
        {message && <div key={message.key} className="dz-toast">{message.text}</div>}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (!api) throw new Error('useToast must be used inside <ToastProvider>');
  return api;
}
