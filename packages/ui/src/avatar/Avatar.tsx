import { cx } from '../internal/cx';
import './avatar.css';

/**
 * First letters of the first two words ("Аня Ковалёва" -> "АК"), upper-cased, code-point safe; "?" for an empty name.
 * Locale independent: toUpperCase, never toLocaleUpperCase (in a Turkish locale "i" would become a dotted capital).
 */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter((w) => w.length > 0);
  const letters = words.slice(0, 2).map((w) => Array.from((Array.from(w)[0] ?? '').toUpperCase())[0] ?? '');
  const out = letters.join('');
  return out === '' ? '?' : out;
}

export interface AvatarProps {
  /** Full name; gives the initials and the accessible name. */
  name: string;
  size?: 'sm' | 'md' | 'lg';
  /** accent: accent-800 ground (the person of the session, the sidebar); neutral: everybody else. */
  tone?: 'accent' | 'neutral';
  /** The person who is on duty now: a 1px accent outline (a line, not a fill). Kept for existing callers. */
  active?: boolean;
  /** When the name is printed right next to the avatar, hide it from assistive technology. */
  decorative?: boolean;
  className?: string;
}

export function Avatar({ name, size = 'md', tone = 'accent', active = false, decorative = false, className }: AvatarProps) {
  return (
    <span
      className={cx('dz-avatar', tone === 'neutral' && 'dz-avatar-neutral', size !== 'md' && `dz-avatar-${size}`, active && 'dz-avatar-active', className)}
      {...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': name })}
    >
      {initialsOf(name)}
    </span>
  );
}
