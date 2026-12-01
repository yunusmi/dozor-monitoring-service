import type { InputHTMLAttributes, ReactNode, Ref } from 'react';
import { Check } from '@phosphor-icons/react/dist/ssr/Check';
import { Minus } from '@phosphor-icons/react/dist/ssr/Minus';
import { cx } from '../internal/cx';
import './checkbox.css';

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'size'> {
  /** Visible label text. */
  label: ReactNode;
  /** Mixed state (shown as a dash, aria-checked="mixed"). */
  indeterminate?: boolean;
  ref?: Ref<HTMLInputElement>;
}

/** Native checkbox, so the state is a check mark (shape), not only the colour of the border. */
export function Checkbox({ label, indeterminate = false, className, ref, ...rest }: CheckboxProps) {
  return (
    <label className={cx('dz-check', className)}>
      <input
        {...rest}
        type="checkbox"
        aria-checked={indeterminate ? 'mixed' : undefined}
        ref={(el) => {
          if (el) el.indeterminate = indeterminate;
          if (typeof ref === 'function') ref(el);
          else if (ref) ref.current = el;
        }}
      />
      <span className="dz-check-box" aria-hidden="true">
        <Check className="dz-check-on" size={12} weight="bold" />
        <Minus className="dz-check-mixed" size={12} weight="bold" />
      </span>
      {label}
    </label>
  );
}
