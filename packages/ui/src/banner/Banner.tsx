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
  className?: string;
}

/** X8. A problem banner is role="alert" (announced at once), a notice is role="status". */
export function Banner({ tone = 'notice', icon, title, children, action, className }: BannerProps) {
  return (
    <div role={tone === 'problem' ? 'alert' : 'status'} className={cx('dz-banner', tone === 'problem' && 'dz-banner-problem', className)}>
      {icon !== undefined && <span className="dz-banner-icon" aria-hidden="true">{icon}</span>}
      <div className="dz-banner-text">
        <p className="dz-banner-title">{title}</p>
        {children !== undefined && <p className="dz-banner-body">{children}</p>}
      </div>
      {action !== undefined && <div className="dz-banner-action">{action}</div>}
    </div>
  );
}
