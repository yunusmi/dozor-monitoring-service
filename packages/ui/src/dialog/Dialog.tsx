import { useId, type HTMLAttributes, type ReactNode, type RefObject } from 'react';
import { cx } from '../internal/cx';
import { ModalSurface } from '../internal/ModalSurface';
import './dialog.css';

export interface DialogProps {
  open: boolean;
  /** Called on Escape and (unless disabled) on a backdrop click. The parent owns `open`. */
  onClose: () => void;
  title: ReactNode;
  children?: ReactNode;
  /** Buttons row, right aligned. */
  actions?: ReactNode;
  /** alertdialog for confirmations of destructive actions. */
  role?: 'dialog' | 'alertdialog';
  dismissOnBackdrop?: boolean;
  /** Element to focus first; defaults to the first focusable element. */
  initialFocus?: RefObject<HTMLElement | null>;
  className?: string;
}

export function Dialog({ open, onClose, title, children, actions, role = 'dialog', dismissOnBackdrop = true, initialFocus, className }: DialogProps) {
  const id = useId();
  const hasBody = children !== undefined && children !== null && children !== false;
  return (
    <ModalSurface
      open={open}
      onClose={onClose}
      backdropClassName="dz-dialog-backdrop"
      panelClassName={cx('dz-dialog', className)}
      role={role}
      labelledBy={`${id}-title`}
      {...(hasBody ? { describedBy: `${id}-body` } : {})}
      dismissOnBackdrop={dismissOnBackdrop}
      {...(initialFocus ? { initialFocus } : {})}
    >
      <h2 id={`${id}-title`} className="dz-dialog-title">{title}</h2>
      {hasBody && <div id={`${id}-body`} className="dz-dialog-body">{children}</div>}
      {actions !== undefined && <div className="dz-dialog-actions">{actions}</div>}
    </ModalSurface>
  );
}

/** The softened paragraph of the dialog body (14px, opacity .85). Text only. */
export function DialogText({ className, ...rest }: HTMLAttributes<HTMLParagraphElement>) {
  return <p {...rest} className={cx('dz-dialog-text', className)} />;
}
