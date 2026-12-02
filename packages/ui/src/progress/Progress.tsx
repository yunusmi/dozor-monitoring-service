import { cx } from '../internal/cx';
import './progress.css';

export interface ProgressProps {
  /** Current value; `null` means indeterminate. A non-finite number is treated as indeterminate, never as full or empty. */
  value: number | null;
  max?: number;
  /** Accessible name. */
  label: string;
  className?: string;
}

export function Progress({ value, max = 100, label, className }: ProgressProps) {
  const validMax = Number.isFinite(max) && max > 0 ? max : 100;
  const determinate = value !== null && Number.isFinite(value);
  const clamped = determinate ? Math.min(Math.max(value, 0), validMax) : 0;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={validMax}
      aria-valuenow={determinate ? clamped : undefined}
      className={cx('dz-progress', !determinate && 'dz-progress-indeterminate', className)}
    >
      <div className="dz-progress-fill" style={determinate ? { width: `${(clamped / validMax) * 100}%` } : undefined} />
    </div>
  );
}
