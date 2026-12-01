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
  /** Accessible name of the group. */
  label: string;
  name?: string;
  /** 44px high options. */
  touch?: boolean;
  className?: string;
}

/** A radio group drawn as a segmented control; native radios give arrow-key navigation and the right semantics. */
export function Segmented<V extends string>({ options, value, onChange, label, name, touch = false, className }: SegmentedProps<V>) {
  const autoName = useId();
  return (
    <div role="radiogroup" aria-label={label} className={cx('dz-seg', touch && 'dz-seg-touch', className)}>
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
