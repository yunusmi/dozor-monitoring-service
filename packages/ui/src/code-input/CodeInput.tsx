import { useRef, type ClipboardEvent, type KeyboardEvent } from 'react';
import { cx } from '../internal/cx';
import './code-input.css';

const DEFAULT_LENGTH = 6;
const MAX_LENGTH = 12;

function safeLength(length: number): number {
  return Number.isInteger(length) && length >= 1 && length <= MAX_LENGTH ? length : DEFAULT_LENGTH;
}

/**
 * Pure editing rule of the code field. `value` is always a gap-free string of digits; `raw` is what the user typed or pasted into
 * cell `index`. An empty (or digit-free) `raw` deletes the digit of that cell and shifts the rest left. One digit replaces the digit of
 * a filled cell or appends. Several digits (paste, autofill) overwrite from the cell on. Never longer than `length`.
 */
export function applyDigits(value: string, index: number, raw: string, length: number): { value: string; focus: number } {
  const len = safeLength(length);
  const base = value.replace(/\D/g, '').slice(0, len);
  const digits = raw.replace(/\D/g, '');
  const cell = Number.isInteger(index) && index >= 0 ? Math.min(index, len - 1) : 0;
  if (digits === '') {
    if (cell >= base.length) return { value: base, focus: Math.min(base.length, len - 1) };
    return { value: base.slice(0, cell) + base.slice(cell + 1), focus: cell };
  }
  const at = Math.min(cell, base.length);
  const tail = digits.length === 1 ? base.slice(at + 1) : '';
  const next = (base.slice(0, at) + digits + tail).slice(0, len);
  return { value: next, focus: Math.min(at + digits.length, len - 1) };
}

export interface CodeInputProps {
  /** Digits entered so far, no gaps. */
  value: string;
  onChange: (value: string) => void;
  /** Called with the full code whenever a change leaves every cell filled. */
  onComplete?: (value: string) => void;
  /** Number of cells; 6 for the e-mail and 2FA codes. Anything but an integer from 1 to 12 falls back to 6. */
  length?: number;
  /** Accessible name of the group ("Код из письма"). */
  label: string;
  /** Accessible name of one cell ("Цифра 3 из 6"); the app owns the wording and the language. */
  getDigitLabel: (index: number, total: number) => string;
  invalid?: boolean;
  disabled?: boolean;
  className?: string;
}

export function CodeInput({ value, onChange, onComplete, length = DEFAULT_LENGTH, label, getDigitLabel, invalid = false, disabled = false, className }: CodeInputProps) {
  const len = safeLength(length);
  const base = value.replace(/\D/g, '').slice(0, len);
  const refs = useRef<Array<HTMLInputElement | null>>([]);

  const commit = (result: { value: string; focus: number }): void => {
    if (result.value !== base) onChange(result.value);
    if (result.value.length === len && result.value !== base) onComplete?.(result.value);
    refs.current[result.focus]?.focus();
  };

  const onCellChange = (index: number, raw: string): void => {
    let typed = raw;
    const old = base[index];
    // typing into a filled cell can leave the old and the new digit in the box: keep the new one
    if (old !== undefined && raw.length === 2) typed = raw.replace(old, '') || raw.slice(-1);
    commit(applyDigits(base, index, typed, len));
  };

  const onKeyDown = (index: number, e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Backspace' && (e.currentTarget.value === '') && index > 0) {
      e.preventDefault();
      commit(applyDigits(base, index - 1, '', len));
    } else if (e.key === 'ArrowLeft' && index > 0) {
      e.preventDefault();
      refs.current[index - 1]?.focus();
    } else if (e.key === 'ArrowRight' && index < len - 1) {
      e.preventDefault();
      refs.current[index + 1]?.focus();
    }
  };

  const onPaste = (index: number, e: ClipboardEvent<HTMLInputElement>): void => {
    e.preventDefault();
    commit(applyDigits(base, index, e.clipboardData.getData('text'), len));
  };

  return (
    <div role="group" aria-label={label} className={cx('dz-code-input', className)}>
      {Array.from({ length: len }, (_, i) => (
        <input
          key={i}
          ref={(el) => { refs.current[i] = el; }}
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete={i === 0 ? 'one-time-code' : 'off'}
          aria-label={getDigitLabel(i, len)}
          aria-invalid={invalid ? true : undefined}
          disabled={disabled}
          value={base[i] ?? ''}
          className="dz-code-cell"
          onChange={(e) => { onCellChange(i, e.target.value); }}
          onKeyDown={(e) => { onKeyDown(i, e); }}
          onPaste={(e) => { onPaste(i, e); }}
          onFocus={(e) => { e.target.select(); }}
        />
      ))}
    </div>
  );
}
