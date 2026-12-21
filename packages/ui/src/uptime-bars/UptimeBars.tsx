import { memo } from 'react';
import { cx } from '../internal/cx';
import './uptime-bars.css';

export type UptimeState = 'up' | 'degraded' | 'down' | 'none';

export interface UptimeDay {
  state: UptimeState;
  /** Tooltip text of the bar, e.g. "12 нояб: 99,2%". Costs one attribute per bar: pass it only where it is read. */
  title?: string;
}

export interface UptimeBarsProps {
  days: readonly UptimeDay[];
  /** Summary for assistive technology ("90 дней: 2 со сбоем, 1 с деградацией"); the bars themselves are decorative. */
  label: string;
  /** md: 20px, lg: 22px (the overview table), xl: 28px (the service page, C1). */
  size?: 'md' | 'lg' | 'xl';
  /**
   * shape (default): a day that was down is 3px taller and a degraded day is 60% high, so up/degraded/down differ in shape and not
   * only in colour.
   * none: exactly the mockup. Open question for the owner (Q-45): the default may be flipped here, in one place.
   */
  cue?: 'shape' | 'none';
  className?: string;
}

function sameDays(a: readonly UptimeDay[], b: readonly UptimeDay[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.state !== b[i]?.state || a[i]?.title !== b[i]?.title) return false;
  }
  return true;
}

function UptimeBarsView({ days, label, size = 'md', cue = 'shape', className }: UptimeBarsProps) {
  return (
    <div role="img" aria-label={label} className={cx('dz-bars', size !== 'md' && `dz-bars-${size}`, cue === 'shape' && 'dz-bars-cue', className)}>
      {days.map((d, i) => (
        <span key={i} title={d.title} className={d.state === 'up' ? 'dz-bar' : `dz-bar dz-bar-${d.state}`} />
      ))}
    </div>
  );
}

/**
 * 90-day strip. A page shows dozens of them (45 services x 90 days = 4050 spans), so it is memoised by content: a parent that
 * re-renders with a fresh but equal array does not re-render the strip.
 */
export const UptimeBars = memo(
  UptimeBarsView,
  (a, b) => a.label === b.label && a.size === b.size && a.cue === b.cue && a.className === b.className && sameDays(a.days, b.days),
);
