import { cx } from '../internal/cx';
import './password-meter.css';

export interface PasswordMeterProps {
  /** 0..4 filled segments. The caller decides the scoring (length, leaked, ...); NaN and out-of-range values become 0 and 0..4. */
  score: number;
  /** Accessible name ("Надёжность пароля"). */
  label: string;
  /** What the score means in words ("Хороший"); read together with the value, so the state is not only colour. */
  valueText: string;
  className?: string;
}

export function PasswordMeter({ score, label, valueText, className }: PasswordMeterProps) {
  const filled = Number.isFinite(score) ? Math.min(4, Math.max(0, Math.round(score))) : 0;
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={4} aria-valuenow={filled} aria-valuetext={valueText} className={cx('dz-meter', className)}>
      {[0, 1, 2, 3].map((i) => (
        <span key={i} className={cx('dz-meter-seg', i < filled && 'dz-meter-seg-on')} />
      ))}
    </div>
  );
}
