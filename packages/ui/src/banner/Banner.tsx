import type { ReactNode } from 'react';
import { cx } from '../internal/cx';
import './banner.css';

/** notice: quiet surface (agent offline, secret expiring); problem: accent outline + glow (an open incident). */
export type BannerTone = 'notice' | 'problem';

export interface BannerProps {
  tone?: BannerTone;
  /** Icon or a StatusDot; decorative, so the title must carry the meaning. */
  icon?: ReactNode;
  title: ReactNode;
  children?: ReactNode;
  /** A link or button at the right ("Инструкция"). */
  action?: ReactNode;
  /**
   * Whether a screen reader is interrupted when the banner appears. none (default): it is plain content, read in its place;
   * polite: role="status"; assertive: role="alert". A banner that is on the page at load must not shout; one that appears
   * later because something broke may ask for polite or assertive.
   */
  announce?: 'none' | 'polite' | 'assertive';
  className?: string;
}

/** X8. */
export function Banner({ tone = 'notice', icon, title, children, action, announce = 'none', className }: BannerProps) {
  const role = announce === 'assertive' ? 'alert' : announce === 'polite' ? 'status' : undefined;
  return (
    <div role={role} className={cx('dz-banner', tone === 'problem' && 'dz-banner-problem', className)}>
      {icon !== undefined && <span className="dz-banner-icon" aria-hidden="true">{icon}</span>}
      <div className="dz-banner-text">
        <div className="dz-banner-title">{title}</div>
        {children !== undefined && <div className="dz-banner-body">{children}</div>}
      </div>
      {action !== undefined && <div className="dz-banner-action">{action}</div>}
    </div>
  );
}
