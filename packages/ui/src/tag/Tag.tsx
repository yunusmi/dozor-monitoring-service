import type { HTMLAttributes } from 'react';
import { cx } from '../internal/cx';
import './tag.css';

export type TagVariant = 'accent' | 'accent-2' | 'neutral' | 'outline';

export interface TagProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: TagVariant;
}

export function Tag({ variant = 'neutral', className, ...rest }: TagProps) {
  return <span {...rest} className={cx('dz-tag', `dz-tag-${variant}`, className)} />;
}
