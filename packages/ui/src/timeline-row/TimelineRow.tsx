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
  /** plain: ring on the ground colour; key: a problem event (accent dot); done: acknowledged (accent-700 dot, accent-400 ring). */
  tone?: 'plain' | 'key' | 'done';
}

export function Timeline({ className, ...rest }: HTMLAttributes<HTMLOListElement>) {
  return <ol {...rest} className={cx('dz-timeline', className)} />;
}

/** A2 chronology row: time (56px) | dot and line | event. */
export function TimelineRow({ time, dateTime, title, detail, tone = 'plain' }: TimelineRowProps) {
  return (
    <li className={cx('dz-tl-row', tone !== 'plain' && `dz-tl-${tone}`)}>
      <time className="dz-tl-time" {...(dateTime !== undefined ? { dateTime } : {})}>{time}</time>
      <span className="dz-tl-rail" aria-hidden="true">
        <span className="dz-tl-dot" />
        <span className="dz-tl-line" />
      </span>
      <div className="dz-tl-body">
        <div className="dz-tl-title">{title}</div>
        {detail !== undefined && <div className="dz-tl-detail">{detail}</div>}
      </div>
    </li>
  );
}
