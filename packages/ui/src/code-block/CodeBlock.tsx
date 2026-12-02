import { useEffect, useRef, useState } from 'react';
import { Check } from '@phosphor-icons/react/dist/ssr/Check';
import { Copy } from '@phosphor-icons/react/dist/ssr/Copy';
import { IconButton } from '../button';
import { cx } from '../internal/cx';
import './code-block.css';

export interface CodeBlockProps {
  code: string;
  /** Accessible name of the code region ("Команда установки агента"). */
  label: string;
  /** Accessible name of the copy button. */
  copyLabel: string;
  /** Announced once, through a live region, after a successful copy. The button keeps its name, so it is not read twice. */
  copiedLabel: string;
  /** Called when the clipboard is unavailable or refuses; the caller decides how to tell the user (e.g. a toast). */
  onCopyError?: (error: unknown) => void;
  /** How long the copied state stays, ms. */
  copiedMs?: number;
  className?: string;
}

export function CodeBlock({ code, label, copyLabel, copiedLabel, onCopyError, copiedMs = 2000, className }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { clearTimeout(timer.current); }, []);

  const copy = async (): Promise<void> => {
    try {
      if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
        throw new Error('Clipboard API is not available');
      }
      await navigator.clipboard.writeText(code);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => { setCopied(false); }, Number.isFinite(copiedMs) && copiedMs > 0 ? copiedMs : 2000);
    } catch (error) {
      setCopied(false);
      onCopyError?.(error);
    }
  };

  return (
    <div className={cx('dz-code', className)}>
      <pre tabIndex={0} role="region" aria-label={label}><code>{code}</code></pre>
      <IconButton
        className="dz-code-copy"
        variant="ghost"
        label={copyLabel}
        icon={copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
        onClick={() => { void copy(); }}
      />
      <span className="dz-sr-only" role="status" aria-live="polite">{copied ? copiedLabel : ''}</span>
    </div>
  );
}
