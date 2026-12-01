import type { AnchorHTMLAttributes, ButtonHTMLAttributes, HTMLAttributes, ReactNode, Ref } from 'react';
import { cx } from '../internal/cx';
import './shell.css';

interface RailCommon {
  icon: ReactNode;
  /** Accessible name; the rail shows icons only. */
  label: string;
  active?: boolean;
  /** Shows the accent dot (new incidents). The text is read with the name, so the badge is not colour alone. */
  badgeLabel?: string;
}

type RailLink = RailCommon & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'children' | 'href' | 'aria-label'> & { href: string; ref?: Ref<HTMLAnchorElement> };
type RailButton = RailCommon & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'aria-label'> & { href?: undefined; ref?: Ref<HTMLButtonElement> };

export type IconRailItemProps = RailLink | RailButton;

function RailContent({ icon, label, badgeLabel }: { icon: ReactNode; label: string; badgeLabel: string | undefined }) {
  return (
    <>
      <span aria-hidden="true" className="dz-rail-icon">{icon}</span>
      <span className="dz-sr-only">{badgeLabel === undefined ? label : `${label}, ${badgeLabel}`}</span>
      {badgeLabel !== undefined && <span className="dz-rail-dot" aria-hidden="true" />}
    </>
  );
}

/** 44x44 target of the 768-1199px layout. */
export function IconRailItem(props: IconRailItemProps) {
  if (props.href !== undefined) {
    const { icon, label, active = false, badgeLabel, className, ...a } = props;
    return (
      <a {...a} aria-current={active ? 'page' : a['aria-current']} className={cx('dz-rail-item', className)}>
        <RailContent icon={icon} label={label} badgeLabel={badgeLabel} />
      </a>
    );
  }
  const { icon, label, active = false, badgeLabel, className, type = 'button', ...b } = props;
  return (
    <button {...b} type={type} aria-current={active ? 'page' : b['aria-current']} className={cx('dz-rail-item', className)}>
      <RailContent icon={icon} label={label} badgeLabel={badgeLabel} />
    </button>
  );
}

export interface IconRailProps extends HTMLAttributes<HTMLElement> {
  label: string;
}

export function IconRail({ label, className, ...rest }: IconRailProps) {
  return <nav {...rest} aria-label={label} className={cx('dz-rail', className)} />;
}
