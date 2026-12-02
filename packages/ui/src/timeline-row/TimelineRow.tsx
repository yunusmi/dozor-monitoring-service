import type { HTMLAttributes, ReactNode } from 'react';
import { cx } from '../internal/cx';
import './timeline-row.css';

export interface TimelineRowProps {
  /** Display text of the time ("03:11:20"). */
  time: string;
  /** Machine-readable time for <time datetime>. */
  dateTime?: string;
  title: ReactNode;
  detail?: ReactNode;
  /** key: a turning point (accent filled dot, glow); plain: a hollow dot. The dot shape differs, so it is not colour alone. */
  tone?: 'plain' | 'key';
}

export function Timeline({ className, ...rest }: HTMLAttributes<HTMLOListElement>) {
  return <ol {...rest} className={cx('dz-timeline', className)} />;
}

/** A2 chronology row: time (56px) | dot | event. */
export function TimelineRow({ time, dateTime, title, detail, tone = 'plain' }: TimelineRowProps) {
  return (
    <li className={cx('dz-tl-row', tone === 'key' && 'dz-tl-key')}>
      <time className="dz-tl-time" {...(dateTime !== undefined ? { dateTime } : {})}>{time}</time>
      <span className="dz-tl-dot" aria-hidden="true" />
      <div>
        <div className="dz-tl-title">{title}</div>
        {detail !== undefined && <div className="dz-tl-detail">{detail}</div>}
      </div>
    </li>
  );
}
