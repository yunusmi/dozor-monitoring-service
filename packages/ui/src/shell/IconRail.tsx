import type { HTMLAttributes, MouseEventHandler, ReactNode } from 'react';
import { cx } from '../internal/cx';
import './shell.css';

export interface IconRailItemProps {
  icon: ReactNode;
  /** Accessible name; the rail shows icons only. */
  label: string;
  active?: boolean;
  href?: string;
  onClick?: MouseEventHandler<HTMLElement>;
  /** Shows the accent dot (new incidents). The text is read with the name, so the badge is not colour alone. */
  badgeLabel?: string;
}

/** 44x44 target of the 768-1199px layout. */
export function IconRailItem({ icon, label, active = false, href, onClick, badgeLabel }: IconRailItemProps) {
  const current = active ? 'page' : undefined;
  const content = (
    <>
      <span aria-hidden="true" className="dz-rail-icon">{icon}</span>
      <span className="dz-sr-only">{badgeLabel === undefined ? label : `${label}, ${badgeLabel}`}</span>
      {badgeLabel !== undefined && <span className="dz-rail-dot" aria-hidden="true" />}
    </>
  );
  if (href !== undefined) {
    return <a href={href} aria-current={current} onClick={onClick} className="dz-rail-item">{content}</a>;
  }
  return <button type="button" aria-current={current} onClick={onClick} className="dz-rail-item">{content}</button>;
}

export interface IconRailProps extends HTMLAttributes<HTMLElement> {
  label: string;
}

export function IconRail({ label, className, ...rest }: IconRailProps) {
  return <nav {...rest} aria-label={label} className={cx('dz-rail', className)} />;
}
