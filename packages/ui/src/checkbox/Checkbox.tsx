import { useEffect, useId, useRef, type ChangeEvent, type InputHTMLAttributes, type ReactNode, type Ref } from 'react';
import { Check } from '@phosphor-icons/react/dist/ssr/Check';
import { Minus } from '@phosphor-icons/react/dist/ssr/Minus';
import { cx } from '../internal/cx';
import './checkbox.css';

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'size'> {
  /** Visible label text. */
  label: ReactNode;
  /** Mixed state. It is controlled: it stays as given until the parent changes it, a click does not clear it by itself. */
  indeterminate?: boolean;
  /** 44px high row. */
  touch?: boolean;
  ref?: Ref<HTMLInputElement>;
}

/** Native checkbox, so the state is a check mark or a dash (shape), not only the colour of the border. */
export function Checkbox({ label, indeterminate = false, touch = false, className, ref, onChange, ...rest }: CheckboxProps) {
  const inner = useRef<HTMLInputElement | null>(null);
  const labelId = useId();
  // a Field passes aria-labelledby (its own label): keep the checkbox's own text in the name instead of replacing it
  const given = rest['aria-labelledby'];
  useEffect(() => {
    if (inner.current) inner.current.indeterminate = indeterminate;
  });
  return (
    <label className={cx('dz-check', touch && 'dz-check-touch', className)}>
      <input
        {...rest}
        type="checkbox"
        aria-labelledby={given === undefined ? undefined : `${given} ${labelId}`}
        ref={(el) => {
          inner.current = el;
          if (typeof ref === 'function') ref(el);
          else if (ref) ref.current = el;
        }}
        onChange={(e: ChangeEvent<HTMLInputElement>) => {
          // the browser clears `indeterminate` on click; put the controlled value back until the parent decides otherwise
          e.currentTarget.indeterminate = indeterminate;
          onChange?.(e);
        }}
      />
      <span className="dz-check-box" aria-hidden="true">
        <Check className="dz-check-on" size={12} weight="bold" />
        <Minus className="dz-check-mixed" size={12} weight="bold" />
      </span>
      <span id={labelId}>{label}</span>
    </label>
  );
}
