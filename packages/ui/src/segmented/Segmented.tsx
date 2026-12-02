import { useId, type ReactNode } from 'react';
import { cx } from '../internal/cx';
import './segmented.css';

export interface SegmentedOption<V extends string> {
  value: V;
  label: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface SegmentedProps<V extends string> {
  options: ReadonlyArray<SegmentedOption<V>>;
  value: V;
  onChange: (value: V) => void;
  /** Accessible name of the group; give this or `aria-labelledby` (Field passes the latter). */
  label?: string;
  name?: string;
  /** 44px high options. */
  touch?: boolean;
  className?: string;
  id?: string;
  'aria-labelledby'?: string | undefined;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
  'aria-required'?: boolean | undefined;
}

/** A radio group drawn as a segmented control; native radios give arrow-key navigation and the right semantics. */
export function Segmented<V extends string>({
  options, value, onChange, label, name, touch = false, className, id, ...aria
}: SegmentedProps<V>) {
  const autoName = useId();
  return (
    <div
      role="radiogroup"
      id={id}
      aria-label={label}
      aria-labelledby={aria['aria-labelledby']}
      aria-describedby={aria['aria-describedby']}
      aria-invalid={aria['aria-invalid']}
      aria-required={aria['aria-required']}
      className={cx('dz-seg', touch && 'dz-seg-touch', className)}
    >
      {options.map((o) => (
        <label key={o.value} className="dz-seg-opt">
          <input
            type="radio"
            name={name ?? autoName}
            value={o.value}
            checked={o.value === value}
            disabled={o.disabled === true}
            onChange={() => { onChange(o.value); }}
          />
          {o.icon}
          {o.label}
        </label>
      ))}
    </div>
  );
}
