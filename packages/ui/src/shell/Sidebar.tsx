import type { HTMLAttributes, MouseEventHandler, ReactNode } from 'react';
import { cx } from '../internal/cx';
import './shell.css';

export interface SidebarItemProps {
  icon?: ReactNode;
  label: ReactNode;
  /** Current page: aria-current="page" and the neutral-800 fill. */
  active?: boolean;
  /** Counter or text at the right ("1"). */
  badge?: ReactNode;
  /** With an href the item is a link (navigation); without, a button. */
  href?: string;
  onClick?: MouseEventHandler<HTMLElement>;
  /** 44px high (tablet and touch). */
  touch?: boolean;
  className?: string;
}

/** Menu entry: an <a> when it has an href, a <button> otherwise. */
export function SidebarItem({ icon, label, active = false, badge, href, onClick, touch = false, className }: SidebarItemProps) {
  const cls = cx('dz-side-item', touch && 'dz-side-touch', className);
  const current = active ? 'page' : undefined;
  const content = (
    <>
      {icon}
      <span>{label}</span>
      {badge !== undefined && <span className="dz-side-badge">{badge}</span>}
    </>
  );
  if (href !== undefined) {
    return <a href={href} aria-current={current} onClick={onClick} className={cls}>{content}</a>;
  }
  return <button type="button" aria-current={current} onClick={onClick} className={cls}>{content}</button>;
}

export interface SidebarProps extends HTMLAttributes<HTMLElement> {
  /** Accessible name of the navigation landmark. */
  label: string;
}

/** 220-232px column on the surface colour; put logo, switcher and SidebarItem children inside. */
export function Sidebar({ label, className, ...rest }: SidebarProps) {
  return <nav {...rest} aria-label={label} className={cx('dz-sidebar', className)} />;
}
