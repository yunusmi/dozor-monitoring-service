import { useId, type ReactNode } from 'react';
import { cx } from '../internal/cx';
import './toggle.css';

export interface ToggleProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  /** Visible label; it also names the switch. */
  label: ReactNode;
  disabled?: boolean;
  className?: string;
  id?: string;
}

/** role="switch" button: Space/Enter toggle, aria-checked carries the state, the knob position is the second cue. */
export function Toggle({ checked, onChange, label, disabled = false, className, id }: ToggleProps) {
  const auto = useId();
  const labelId = `${auto}-label`;
  return (
    <span className={cx('dz-toggle', className)}>
      <button
        type="button"
        id={id}
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        disabled={disabled}
        className="dz-toggle-track"
        onClick={() => { onChange(!checked); }}
      />
      <span id={labelId}>{label}</span>
    </span>
  );
}
