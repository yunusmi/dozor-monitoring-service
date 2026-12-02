import { useId, type InputHTMLAttributes, type ReactNode, type Ref } from 'react';
import { cx } from '../internal/cx';
import '../checkbox/checkbox.css';
import './radio.css';

export interface RadioProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'size'> {
  label: ReactNode;
  /** 44px high row. */
  touch?: boolean;
  ref?: Ref<HTMLInputElement>;
}

/** Native radio; give the radios of one group the same `name` (arrow keys then work for free), or use RadioGroup. */
export function Radio({ label, touch = false, className, ...rest }: RadioProps) {
  const labelId = useId();
  const given = rest['aria-labelledby'];
  return (
    <label className={cx('dz-radio', touch && 'dz-radio-touch', className)}>
      <input {...rest} type="radio" aria-labelledby={given === undefined ? undefined : `${given} ${labelId}`} />
      <span className="dz-radio-dot" aria-hidden="true" />
      <span id={labelId}>{label}</span>
    </label>
  );
}

export interface RadioOption<V extends string> {
  value: V;
  label: ReactNode;
  disabled?: boolean;
}

export interface RadioGroupProps<V extends string> {
  options: ReadonlyArray<RadioOption<V>>;
  value: V | null;
  onChange: (value: V) => void;
  /** Accessible name; give this or `aria-labelledby`. */
  label?: string;
  name?: string;
  touch?: boolean;
  orientation?: 'vertical' | 'horizontal';
  className?: string;
  id?: string;
  'aria-labelledby'?: string | undefined;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
  'aria-required'?: boolean | undefined;
}

/** A named radiogroup of Radio: one name for the browser's arrow keys, controlled value, group-level aria. */
export function RadioGroup<V extends string>({
  options, value, onChange, label, name, touch = false, orientation = 'vertical', className, id, ...aria
}: RadioGroupProps<V>) {
  const auto = useId();
  return (
    <div
      role="radiogroup"
      id={id}
      aria-label={label}
      aria-labelledby={aria['aria-labelledby']}
      aria-describedby={aria['aria-describedby']}
      aria-invalid={aria['aria-invalid']}
      aria-required={aria['aria-required']}
      className={cx('dz-radio-group', orientation === 'horizontal' && 'dz-radio-group-row', className)}
    >
      {options.map((o) => (
        <Radio
          key={o.value}
          name={name ?? auto}
          value={o.value}
          label={o.label}
          touch={touch}
          checked={o.value === value}
          disabled={o.disabled === true}
          onChange={() => { onChange(o.value); }}
        />
      ))}
    </div>
  );
}
