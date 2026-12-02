import type { ReactNode } from 'react';
import { cx } from '../internal/cx';
import './empty-state.css';

export interface EmptyStateProps {
  /** A Phosphor icon element (decorative; the title carries the meaning). */
  icon: ReactNode;
  title: ReactNode;
  titleLevel?: 2 | 3 | 4 | 5 | 6;
  description?: ReactNode;
  /** A button or link that leads out of the empty state ("Добавить сервис"). */
  action?: ReactNode;
  className?: string;
}

/** X7: quiet, bordered; the way forward is one action. */
export function EmptyState({ icon, title, titleLevel = 3, description, action, className }: EmptyStateProps) {
  const Heading = `h${titleLevel}` as const;
  return (
    <section className={cx('dz-empty', className)}>
      <span className="dz-empty-icon" aria-hidden="true">{icon}</span>
      <Heading className="dz-empty-title">{title}</Heading>
      {description !== undefined && <div className="dz-empty-desc">{description}</div>}
      {action}
    </section>
  );
}
