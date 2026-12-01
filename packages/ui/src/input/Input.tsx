import type { InputHTMLAttributes, Ref } from 'react';
import { cx } from '../internal/cx';
import './input.css';

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  /** Sets aria-invalid; the visible error text comes from Field. */
  invalid?: boolean;
  /** 44px high (touch screens). */
  touch?: boolean;
  ref?: Ref<HTMLInputElement>;
}

export function Input({ invalid = false, touch = false, className, type = 'text', ...rest }: InputProps) {
  return (
    <input
      {...rest}
      type={type}
      aria-invalid={invalid ? true : rest['aria-invalid']}
      className={cx('dz-input', touch && 'dz-input-touch', className)}
    />
  );
}
