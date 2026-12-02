import { cx } from '../internal/cx';
import './status-dot.css';

/** healthy: quiet grey; degraded: ring; problem: accent + glow; unknown: dim ring. */
export type DotStatus = 'healthy' | 'degraded' | 'problem' | 'unknown';

export interface StatusDotProps {
  status: DotStatus;
  /** Text alternative ("Работает", "Сбой"...). The state never rests on colour alone: shape differs and this text is read. */
  label: string;
  /** Pulsing ring; only for `problem` and not under prefers-reduced-motion. */
  pulse?: boolean;
  className?: string;
}

export function StatusDot({ status, label, pulse = false, className }: StatusDotProps) {
  return (
    <span
      role="img"
      aria-label={label}
      className={cx('dz-dot', `dz-dot-${status}`, pulse && status === 'problem' && 'dz-dot-pulse', className)}
    />
  );
}
