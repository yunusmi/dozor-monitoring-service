import { useId, type ReactNode } from 'react';
import { X } from '@phosphor-icons/react/dist/ssr/X';
import { IconButton } from '../button';
import { cx } from '../internal/cx';
import { ModalSurface } from '../internal/ModalSurface';
import './drawer.css';

export type DrawerSide = 'left' | 'right' | 'bottom';

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children?: ReactNode;
  /** left: menu sheet of the narrow web layout (300px); right: details; bottom: Android bottom sheet. */
  side?: DrawerSide;
  /** Accessible name of the close button; omit to render no button (Escape and backdrop still close). */
  closeLabel?: string;
  className?: string;
}

export function Drawer({ open, onClose, title, children, side = 'right', closeLabel, className }: DrawerProps) {
  const id = useId();
  return (
    <ModalSurface
      open={open}
      onClose={onClose}
      backdropClassName="dz-drawer-backdrop"
      panelClassName={cx('dz-drawer', className)}
      side={side}
      role="dialog"
      labelledBy={`${id}-title`}
    >
      <div className="dz-drawer-head">
        <h2 id={`${id}-title`} className="dz-drawer-title">{title}</h2>
        {closeLabel !== undefined && <IconButton variant="secondary" className="dz-drawer-close" label={closeLabel} icon={<X size={18} aria-hidden="true" />} onClick={onClose} />}
      </div>
      {children}
    </ModalSurface>
  );
}
