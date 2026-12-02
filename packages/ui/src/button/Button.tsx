import type { AnchorHTMLAttributes, ButtonHTMLAttributes, MouseEvent, ReactNode, Ref } from 'react';
import { CircleNotch } from '@phosphor-icons/react/dist/ssr/CircleNotch';
import { cx } from '../internal/cx';
import './button.css';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost';
/** md is the desktop size; touch is 44px, lg is 48px (sticky mobile actions). */
export type ButtonSize = 'md' | 'touch' | 'lg';

interface ButtonLook {
  variant?: ButtonVariant | undefined;
  size?: ButtonSize | undefined;
  /** Full width. */
  block?: boolean | undefined;
  /** Optional icon before the label. */
  icon?: ReactNode;
}

function classes({ variant = 'secondary', size = 'md', block = false }: ButtonLook, className: string | undefined): string {
  return cx('dz-btn', `dz-btn-${variant}`, size !== 'md' && `dz-btn-${size}`, block && 'dz-btn-block', className);
}

export interface ButtonProps extends ButtonLook, Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  /**
   * Shows the circle-notch spinner and blocks clicks and submits. The button stays focusable (aria-disabled, not `disabled`), so keyboard
   * focus is not thrown to <body> in the middle of a dialog or a form. The label stays, so the width does not jump.
   */
  loading?: boolean;
  children?: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

export function Button({ variant, size, block, icon, loading = false, className, children, disabled, onClick, type = 'button', ...rest }: ButtonProps) {
  const handleClick = (e: MouseEvent<HTMLButtonElement>): void => {
    if (loading) {
      e.preventDefault();
      return;
    }
    onClick?.(e);
  };
  return (
    <button
      {...rest}
      type={type}
      disabled={disabled === true}
      aria-busy={loading ? true : undefined}
      aria-disabled={loading ? true : undefined}
      onClick={handleClick}
      className={classes({ variant, size, block }, className)}
    >
      {loading ? <CircleNotch className="dz-btn-spinner" size={16} aria-hidden="true" /> : icon}
      {children}
    </button>
  );
}

export interface ButtonLinkProps extends ButtonLook, Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'children' | 'href'> {
  href: string;
  /** A link cannot be disabled: this removes it from the tab order, sets aria-disabled and cancels the navigation. */
  disabled?: boolean;
  children?: ReactNode;
  ref?: Ref<HTMLAnchorElement>;
}

/** A link (real navigation, middle click, "open in a new tab") that looks like a Button. */
export function ButtonLink({ variant, size, block, icon, className, children, disabled = false, onClick, href, ...rest }: ButtonLinkProps) {
  return (
    <a
      {...rest}
      // no href while disabled: a middle click or "open in a new tab" must not navigate either (role keeps it a link for screen readers)
      {...(disabled ? { role: 'link' } : { href })}
      aria-disabled={disabled ? true : undefined}
      tabIndex={disabled ? -1 : rest.tabIndex}
      onClick={(e) => {
        if (disabled) {
          e.preventDefault();
          return;
        }
        onClick?.(e);
      }}
      className={classes({ variant, size, block }, className)}
    >
      {icon}
      {children}
    </a>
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
