import { cx } from '../internal/cx';
import './status-dot.css';

/** healthy: quiet grey; degraded: accent-600; problem: accent + glow; unknown: dim ring. */
export type DotStatus = 'healthy' | 'degraded' | 'problem' | 'unknown';

export interface StatusDotProps {
  status: DotStatus;
  /** Text alternative ("Работает", "Сбой"...): the state is read, not only seen. */
  label: string;
  /** Pulsing ring; only for `problem`, and not under prefers-reduced-motion. */
  pulse?: boolean;
  /**
   * shape (default): a problem dot has a thin ring, so the main pair healthy/problem differs in shape and not only in colour.
   * none: exactly the mockup. Open question for the owner (Q-45): the default may be flipped here, in one place.
   */
  cue?: 'shape' | 'none';
  className?: string;
}

export function StatusDot({ status, label, pulse = false, cue = 'shape', className }: StatusDotProps) {
  return (
    <span
      role="img"
      aria-label={label}
      className={cx('dz-dot', `dz-dot-${status}`, cue === 'shape' && 'dz-dot-cue', pulse && status === 'problem' && 'dz-dot-pulse', className)}
    />
  );
}
