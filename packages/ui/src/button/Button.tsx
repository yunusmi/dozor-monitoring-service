import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react';
import { CircleNotch } from '@phosphor-icons/react/dist/ssr/CircleNotch';
import { cx } from '../internal/cx';
import './button.css';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost';
/** md is the desktop size; touch is 44px, lg is 48px (sticky mobile actions). */
export type ButtonSize = 'md' | 'touch' | 'lg';

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Full width. */
  block?: boolean;
  /** Shows the circle-notch spinner, sets aria-busy and blocks clicks. The label stays, so the width does not jump. */
  loading?: boolean;
  /** Optional icon before the label. */
  icon?: ReactNode;
  children?: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

export function Button({
  variant = 'secondary', size = 'md', block = false, loading = false, icon, className, children, disabled, type = 'button', ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      disabled={disabled === true || loading}
      aria-busy={loading ? true : undefined}
      className={cx('dz-btn', `dz-btn-${variant}`, size !== 'md' && `dz-btn-${size}`, block && 'dz-btn-block', className)}
    >
      {loading ? <CircleNotch className="dz-btn-spinner" size={16} aria-hidden="true" /> : icon}
      {children}
    </button>
  );
}

export interface IconButtonProps extends Omit<ButtonProps, 'children' | 'icon' | 'block' | 'aria-label'> {
  /** Accessible name; icon buttons have no visible text. */
  label: string;
  icon: ReactNode;
}

export function IconButton({ label, icon, variant = 'secondary', className, loading = false, ...rest }: IconButtonProps) {
  return (
    <Button {...rest} loading={loading} variant={variant} aria-label={label} className={cx('dz-btn-icon', className)}>
      {loading ? null : icon}
    </Button>
  );
}
