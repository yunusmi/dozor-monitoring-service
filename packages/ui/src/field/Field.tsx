import { useId, type ReactNode } from 'react';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { cx } from '../internal/cx';
import './field.css';

export interface FieldControlProps {
  id: string;
  'aria-describedby': string | undefined;
  'aria-invalid': true | undefined;
  'aria-required': true | undefined;
}

export interface FieldProps {
  label: ReactNode;
  hint?: ReactNode;
  /** Presence marks the control invalid. The text comes with an icon, so the state is not colour alone. */
  error?: ReactNode;
  required?: boolean;
  className?: string;
  /** Render prop: spread the given props on the control (Input, Textarea, Select...). */
  children: (control: FieldControlProps) => ReactNode;
}

export function Field({ label, hint, error, required = false, className, children }: FieldProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const hasError = error !== undefined && error !== null && error !== false && error !== '';
  const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== '';
  const describedBy = [hasHint ? hintId : null, hasError ? errorId : null].filter((s): s is string => s !== null).join(' ');
  return (
    <div className={cx('dz-field', className)}>
      <label htmlFor={id}>{label}</label>
      {children({
        id,
        'aria-describedby': describedBy === '' ? undefined : describedBy,
        'aria-invalid': hasError ? true : undefined,
        'aria-required': required ? true : undefined,
      })}
      {hasHint && <p id={hintId} className="dz-field-hint">{hint}</p>}
      {hasError && (
        <p id={errorId} className="dz-field-error">
          <WarningCircle size={14} aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}
    </div>
  );
}
