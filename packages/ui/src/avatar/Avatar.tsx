import { cx } from '../internal/cx';
import './avatar.css';

/** First letters of the first two words ("Аня Ковалёва" -> "АК"), upper-cased, code-point safe; "?" for an empty name. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter((w) => w.length > 0);
  const letters = words.slice(0, 2).map((w) => Array.from(w)[0] ?? '');
  const out = letters.join('').toLocaleUpperCase();
  return out === '' ? '?' : out;
}

export interface AvatarProps {
  /** Full name; gives the initials and the accessible name. */
  name: string;
  size?: 'sm' | 'md' | 'lg';
  /** Marks the person who is on duty now (accent outline). */
  active?: boolean;
  /** When the name is printed right next to the avatar, hide it from assistive technology. */
  decorative?: boolean;
  className?: string;
}

export function Avatar({ name, size = 'md', active = false, decorative = false, className }: AvatarProps) {
  return (
    <span
      className={cx('dz-avatar', size !== 'md' && `dz-avatar-${size}`, active && 'dz-avatar-active', className)}
      {...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': name })}
    >
      {initialsOf(name)}
    </span>
  );
}
