import type { InputHTMLAttributes, ReactNode, Ref } from 'react';
import { cx } from '../internal/cx';
import '../checkbox/checkbox.css';
import './radio.css';

export interface RadioProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'size'> {
  label: ReactNode;
  ref?: Ref<HTMLInputElement>;
}

/** Native radio; give the radios of one group the same `name` (arrow keys then work for free). */
export function Radio({ label, className, ...rest }: RadioProps) {
  return (
    <label className={cx('dz-radio', className)}>
      <input {...rest} type="radio" />
      <span className="dz-radio-dot" aria-hidden="true" />
      {label}
    </label>
  );
}
