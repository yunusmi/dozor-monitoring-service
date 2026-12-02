import type { ReactNode } from 'react';
import { cx } from '../internal/cx';
import './toggle.css';

export interface ToggleProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  /** Visible label: it names the switch and clicking it toggles. */
  label: ReactNode;
  disabled?: boolean;
  /** 44px high row (the whole row is the hit area). */
  touch?: boolean;
  className?: string;
  id?: string;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
}

/**
 * role="switch" button inside a <label>: Space/Enter toggle, clicking the text toggles too, aria-checked carries the state and the knob
 * position is the second cue. The hit area is the label row, never a pseudo-element that could overlap its neighbours.
 */
export function Toggle({ checked, onChange, label, disabled = false, touch = false, className, id, ...aria }: ToggleProps) {
  return (
    <label className={cx('dz-toggle', touch && 'dz-toggle-touch', disabled && 'dz-toggle-disabled', className)}>
      <button
        type="button"
        id={id}
        role="switch"
        aria-checked={checked}
        aria-describedby={aria['aria-describedby']}
        aria-invalid={aria['aria-invalid']}
        disabled={disabled}
        className="dz-toggle-track"
        onClick={() => { onChange(!checked); }}
      />
      <span>{label}</span>
    </label>
  );
}
