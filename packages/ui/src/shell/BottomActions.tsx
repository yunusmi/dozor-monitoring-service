import type { ReactNode } from 'react';
import '../button/button.css';
import { cx } from '../internal/cx';
import './shell.css';

export interface BottomActionsProps {
  /** Accessible name of the group ("Действия с инцидентом"). */
  label: string;
  /** Usually two <Button size="lg">; they share the width and are 48px high. */
  children: ReactNode;
  className?: string;
}

/** Sticky bottom bar with the incident actions of the narrow layout; respects the device safe area. */
export function BottomActions({ label, children, className }: BottomActionsProps) {
  return (
    <div role="group" aria-label={label} className={cx('dz-bottom-actions', className)}>
      {children}
    </div>
  );
}
