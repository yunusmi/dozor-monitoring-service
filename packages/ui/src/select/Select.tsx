import type { Ref, SelectHTMLAttributes } from 'react';
import { CaretDown } from '@phosphor-icons/react/dist/ssr/CaretDown';
import { cx } from '../internal/cx';
import '../input/input.css';

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'size'> {
  invalid?: boolean;
  touch?: boolean;
  ref?: Ref<HTMLSelectElement>;
}

/** A native <select> (keyboard, mobile pickers and screen readers for free) drawn like .input. Options are children. */
export function Select({ invalid = false, touch = false, className, children, ...rest }: SelectProps) {
  return (
    <span className="dz-select-wrap">
      <select
        {...rest}
        aria-invalid={invalid ? true : rest['aria-invalid']}
        className={cx('dz-input', touch && 'dz-input-touch', className)}
      >
        {children}
      </select>
      <span className="dz-select-caret" aria-hidden="true">
        <CaretDown size={14} />
      </span>
    </span>
  );
}
