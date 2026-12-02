import { useId, type ReactNode } from 'react';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { cx } from '../internal/cx';
import './field.css';

/** Spread these on the control (Input, Textarea, Select, Segmented, Toggle, CodeInput...). */
export interface FieldControlProps {
  id: string;
  'aria-describedby': string | undefined;
  'aria-invalid': true | undefined;
  'aria-required': true | undefined;
  /** The label element: group controls (segmented, code input) are named by it. */
  'aria-labelledby': string;
}

export interface FieldProps {
  label: ReactNode;
  hint?: ReactNode;
  /** Presence marks the control invalid. The text comes with an icon, so the state is not colour alone. */
  error?: ReactNode;
  required?: boolean;
  className?: string;
  /** Render prop: spread the given props on the control. */
  children: (control: FieldControlProps) => ReactNode;
}

function present(node: ReactNode): boolean {
  return node !== undefined && node !== null && node !== false && node !== '';
}

export function Field({ label, hint, error, required = false, className, children }: FieldProps) {
  const id = useId();
  const labelId = `${id}-label`;
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const hasError = present(error);
  const hasHint = present(hint);
  const describedBy = [hasHint ? hintId : null, hasError ? errorId : null].filter((s): s is string => s !== null).join(' ');
  return (
    <div className={cx('dz-field', className)}>
      <label id={labelId} htmlFor={id}>{label}</label>
      {children({
        id,
        'aria-describedby': describedBy === '' ? undefined : describedBy,
        'aria-invalid': hasError ? true : undefined,
        'aria-required': required ? true : undefined,
        'aria-labelledby': labelId,
      })}
      {hasHint && <div id={hintId} className="dz-field-hint">{hint}</div>}
      {hasError && (
        <div id={errorId} className="dz-field-error">
          <WarningCircle size={14} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
    </div>
  );
}
