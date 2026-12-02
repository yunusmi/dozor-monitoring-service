import { useRef, type ClipboardEvent, type KeyboardEvent } from 'react';
import { cx } from '../internal/cx';
import './code-input.css';

const DEFAULT_LENGTH = 6;
const MAX_LENGTH = 12;

function safeLength(length: number): number {
  return Number.isInteger(length) && length >= 1 && length <= MAX_LENGTH ? length : DEFAULT_LENGTH;
}

/**
 * Pure editing rule of the code field. `value` is always a gap-free string of digits; `raw` is what the user typed or pasted into cell
 * `index`.
 * - `raw === ''` is a deletion: the digit of that cell goes and the rest shifts left.
 * - `raw` without any digit changes nothing (a letter, a symbol: never a deletion).
 * - one digit replaces the digit of a filled cell, or is appended.
 * - several digits (paste, autofill): a full code or more replaces everything; fewer overwrite from the cell on.
 * Never longer than `length`.
 */
export function applyDigits(value: string, index: number, raw: string, length: number): { value: string; focus: number } {
  const len = safeLength(length);
  const base = value.replace(/\D/g, '').slice(0, len);
  const cell = Number.isInteger(index) && index >= 0 ? Math.min(index, len - 1) : 0;
  if (raw === '') {
    if (cell >= base.length) return { value: base, focus: Math.min(base.length, len - 1) };
    return { value: base.slice(0, cell) + base.slice(cell + 1), focus: cell };
  }
  const digits = raw.replace(/\D/g, '');
  if (digits === '') return { value: base, focus: cell };
  if (digits.length >= len) return { value: digits.slice(0, len), focus: len - 1 };
  const at = Math.min(cell, base.length);
  // overwrite from the cell on: the digits that were after the pasted ones stay ("1234" + "99" at cell 2 -> "1299")
  return { value: (base.slice(0, at) + digits + base.slice(at + digits.length)).slice(0, len), focus: Math.min(at + digits.length, len - 1) };
}

/**
 * The digits of a pasted text, or null when it is not a code. A code is digits with spaces or hyphens ("482 913", "482-913"), or a
 * longer text that holds exactly one separate run of `length` digits ("Dozor 2026: код 482913" -> "482913"; the year is not a code).
 * Anything else is refused, so a pasted message can never turn into a wrong code.
 */
export function parsePaste(text: string, length: number): string | null {
  const len = safeLength(length);
  if (/^[\s\d-]*$/.test(text)) {
    const digits = text.replace(/\D/g, '');
    return digits === '' ? null : digits;
  }
  const runs = Array.from(text.matchAll(/(?<!\d)\d+(?!\d)/g), (m) => m[0]).filter((r) => r.length === len);
  return runs.length === 1 ? (runs[0] ?? null) : null;
}

export interface CodeInputProps {
  /** Digits entered so far, no gaps. */
  value: string;
  onChange: (value: string) => void;
  /** Called with the full code whenever a change leaves every cell filled. */
  onComplete?: (value: string) => void;
  /** Number of cells; 6 for the e-mail and 2FA codes. Anything but an integer from 1 to 12 falls back to 6. */
  length?: number;
  /** lg: 52x60 (confirmation screen A1); md: 40x50 (A4). */
  size?: 'md' | 'lg';
  /** Accessible name of the group; give this or `aria-labelledby` (Field passes the latter). */
  label?: string;
  /** Accessible name of one cell ("Цифра 3 из 6"); the app owns the wording and the language. */
  getDigitLabel: (index: number, total: number) => string;
  /**
   * Spoken, through a polite live region, whenever the value changes ("Введено 482913", "Введено 4 из 6"): after a paste or an
   * autofill the screen reader would otherwise only hear the one focused cell. Omit it and nothing is announced.
   */
  getValueLabel?: (value: string, total: number) => string;
  invalid?: boolean;
  disabled?: boolean;
  className?: string;
  /** Goes to the first cell (so a Field label can point at it). */
  id?: string;
  'aria-labelledby'?: string | undefined;
  /** Goes to every cell, so a hint or an error is read wherever the focus is. */
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
  'aria-required'?: boolean | undefined;
}

export function CodeInput({
  value, onChange, onComplete, length = DEFAULT_LENGTH, size = 'lg', label, getDigitLabel, getValueLabel, invalid = false, disabled = false, className, id, ...aria
}: CodeInputProps) {
  const len = safeLength(length);
  const base = value.replace(/\D/g, '').slice(0, len);
  const refs = useRef<Array<HTMLInputElement | null>>([]);
  const isInvalid = invalid || aria['aria-invalid'] === true;
  const nextCell = Math.min(base.length, len - 1);

  /**
   * onComplete fires on the TRANSITION to complete, or when a whole code is put in at once (paste, autofill; also the same code
   * again). Editing a digit of a code that is already complete (typing over a rejected code, a held key) never fires it: that would
   * submit a wrong code for every keystroke.
   */
  const commit = (result: { value: string; focus: number }, replacedAll = false): void => {
    if (result.value !== base) onChange(result.value);
    if (result.value.length === len && (base.length < len || replacedAll)) onComplete?.(result.value);
    refs.current[result.focus]?.focus();
  };

  const onCellChange = (index: number, raw: string): void => {
    let typed = raw;
    const old = base[index];
    // typing into a filled cell can leave the old and the new digit in the box: keep the new one
    if (old !== undefined && raw.length === 2) typed = raw.replace(old, '') || raw.slice(-1);
    // several digits at once (autofill of the whole code into a cell) is a whole-code replace
    commit(applyDigits(base, index, typed, len), typed.replace(/\D/g, '').length >= len);
  };

  const onKeyDown = (index: number, e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.nativeEvent.isComposing) return;
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    if (plain && e.key.length === 1) {
      // a digit is handled here (typing the digit that is already in the cell raises no change event, but must still advance);
      // anything else printable is refused, so a letter can never replace or delete a digit
      e.preventDefault();
      // a held key repeats: the first press counts, the repeats do not
      if (/^\d$/.test(e.key) && !e.repeat) commit(applyDigits(base, index, e.key, len));
    } else if (e.key === 'Backspace' && e.currentTarget.value === '' && index > 0) {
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
    const digits = parsePaste(e.clipboardData.getData('text'), len);
    if (digits === null) return; // not a code (a message, letters): nothing changes
    commit(applyDigits(base, index, digits, len), digits.length >= len);
  };

  return (
    <div
      role="group"
      aria-label={label}
      aria-labelledby={aria['aria-labelledby']}
      className={cx('dz-code-input', size === 'md' && 'dz-code-input-md', className)}
    >
      {Array.from({ length: len }, (_, i) => (
        <input
          key={i}
          id={i === 0 ? id : undefined}
          ref={(el) => { refs.current[i] = el; }}
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete={i === 0 ? 'one-time-code' : 'off'}
          aria-label={getDigitLabel(i, len)}
          aria-describedby={aria['aria-describedby']}
          aria-invalid={isInvalid ? true : undefined}
          aria-required={aria['aria-required']}
          disabled={disabled}
          value={base[i] ?? ''}
          className={cx('dz-code-cell', i === nextCell && !disabled && 'dz-code-cell-next')}
          onChange={(e) => { onCellChange(i, e.target.value); }}
          onKeyDown={(e) => { onKeyDown(i, e); }}
          onPaste={(e) => { onPaste(i, e); }}
          onFocus={(e) => { e.target.select(); }}
        />
      ))}
      {getValueLabel && <span className="dz-sr-only" role="status" aria-live="polite">{base === '' ? '' : getValueLabel(base, len)}</span>}
    </div>
  );
}
