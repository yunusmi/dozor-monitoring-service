import type { HTMLAttributes, ReactNode } from 'react';
import { cx } from '../internal/cx';
import './card.css';

export type CardElevation = 'sm' | 'md' | 'lg';

export interface CardProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  /** Small uppercase accent label above the title. */
  kicker?: ReactNode;
  title?: ReactNode;
  /** Heading level of the title; the page decides, so it is explicit. */
  titleLevel?: 2 | 3 | 4 | 5 | 6;
  /** Footer line (11px, muted). */
  meta?: ReactNode;
  elevation?: CardElevation;
  /** Accent outline and glow for a card that holds a problem. Never a fill. */
  problem?: boolean;
}

export function Card({ kicker, title, titleLevel = 3, meta, elevation, problem = false, className, children, ...rest }: CardProps) {
  const Heading = `h${titleLevel}` as const;
  return (
    <section {...rest} className={cx('dz-card', elevation && `dz-elev-${elevation}`, problem && 'dz-card-problem', className)}>
      {kicker !== undefined && <div className="dz-card-kicker">{kicker}</div>}
      {title !== undefined && <Heading className="dz-card-title">{title}</Heading>}
      {children !== undefined && <div className="dz-card-body">{children}</div>}
      {meta !== undefined && <div className="dz-card-meta">{meta}</div>}
    </section>
  );
}
