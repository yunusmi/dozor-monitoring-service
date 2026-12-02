import type { AnchorHTMLAttributes, ButtonHTMLAttributes, HTMLAttributes, ReactNode, Ref } from 'react';
import { cx } from '../internal/cx';
import './shell.css';

interface SidebarItemCommon {
  icon?: ReactNode;
  label: ReactNode;
  /** Current page: aria-current="page" and the neutral-800 fill. */
  active?: boolean;
  /** Counter or text at the right ("1"). */
  badge?: ReactNode;
  /** What the badge means for a screen reader ("1 открытый"); without it a bare "1" is read after the name. */
  badgeLabel?: string;
  /** 44px high (tablet and touch). */
  touch?: boolean;
}

type LinkItem = SidebarItemCommon &
  Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'children' | 'href'> & { href: string; ref?: Ref<HTMLAnchorElement> };
type ButtonItem = SidebarItemCommon &
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & { href?: undefined; ref?: Ref<HTMLButtonElement> };

/** With an href the item is a link (navigation); without, a button. Every other attribute and the ref reach the element. */
export type SidebarItemProps = LinkItem | ButtonItem;

export function SidebarItem(props: SidebarItemProps) {
  if (props.href !== undefined) {
    const { icon, label, active = false, badge, badgeLabel, touch = false, className, ...a } = props;
    return (
      <a {...a} aria-current={active ? 'page' : a['aria-current']} className={cx('dz-side-item', touch && 'dz-side-touch', className)}>
        <ItemContent icon={icon} label={label} badge={badge} badgeLabel={badgeLabel} />
      </a>
    );
  }
  const { icon, label, active = false, badge, badgeLabel, touch = false, className, type = 'button', ...b } = props;
  return (
    <button {...b} type={type} aria-current={active ? 'page' : b['aria-current']} className={cx('dz-side-item', touch && 'dz-side-touch', className)}>
      <ItemContent icon={icon} label={label} badge={badge} badgeLabel={badgeLabel} />
    </button>
  );
}

function ItemContent({ icon, label, badge, badgeLabel }: { icon: ReactNode; label: ReactNode; badge: ReactNode; badgeLabel: string | undefined }) {
  return (
    <>
      {icon}
      <span>{label}</span>
      {badge !== undefined && <span className="dz-side-badge" aria-hidden={badgeLabel === undefined ? undefined : true}>{badge}</span>}
      {badgeLabel !== undefined && <span className="dz-sr-only">{badgeLabel}</span>}
    </>
  );
}

export interface SidebarProps extends HTMLAttributes<HTMLElement> {
  /** Accessible name of the navigation landmark. */
  label: string;
}

/** 220-232px column on the surface colour; put logo, switcher and SidebarItem children inside. */
export function Sidebar({ label, className, ...rest }: SidebarProps) {
  return <nav {...rest} aria-label={label} className={cx('dz-sidebar', className)} />;
}
