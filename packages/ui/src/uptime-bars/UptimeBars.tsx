import { cx } from '../internal/cx';
import './uptime-bars.css';

export type UptimeState = 'up' | 'degraded' | 'down' | 'none';

export interface UptimeDay {
  state: UptimeState;
  /** Tooltip text of the bar, e.g. "12 нояб: 99,2%". */
  title?: string;
}

export interface UptimeBarsProps {
  days: readonly UptimeDay[];
  /** Summary for assistive technology ("90 дней: 2 со сбоем, 1 с деградацией"); the bars themselves are decorative. */
  label: string;
  size?: 'md' | 'lg';
  className?: string;
}

/** 90-day strip: bars 2px apart, 20-22px high. Healthy is grey, degraded is shorter in accent-600, down is accent. */
export function UptimeBars({ days, label, size = 'md', className }: UptimeBarsProps) {
  return (
    <div role="img" aria-label={label} className={cx('dz-bars', size === 'lg' && 'dz-bars-lg', className)}>
      {days.map((d, i) => (
        <span key={i} title={d.title} className={cx('dz-bar', d.state !== 'up' && `dz-bar-${d.state}`)} data-state={d.state} />
      ))}
    </div>
  );
}
