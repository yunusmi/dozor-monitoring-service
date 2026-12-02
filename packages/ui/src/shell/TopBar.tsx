import type { ReactNode } from 'react';
import { cx } from '../internal/cx';
import './shell.css';

export interface TopBarProps {
  /** Left slot: the burger IconButton (it needs its own accessible name) or a back link. */
  leading?: ReactNode;
  title: ReactNode;
  /** Right slot: icon buttons. */
  actions?: ReactNode;
  className?: string;
}

/** 56px top bar of the narrow web layout (< 768px). */
export function TopBar({ leading, title, actions, className }: TopBarProps) {
  return (
    <header className={cx('dz-topbar', className)}>
      {leading}
      <div className="dz-topbar-title">{title}</div>
      {actions !== undefined && <div className="dz-topbar-actions">{actions}</div>}
    </header>
  );
}
