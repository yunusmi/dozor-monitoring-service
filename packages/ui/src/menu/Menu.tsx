import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from '../internal/cx';
import '../button/button.css';
import './menu.css';

export interface MenuItem {
  id: string;
  label: ReactNode;
  onSelect: () => void;
  icon?: ReactNode;
  disabled?: boolean;
  /** Destructive action: shown with the accent text colour (and the label should say so). */
  danger?: boolean;
}

export interface MenuProps {
  items: readonly MenuItem[];
  /** Content of the trigger button (text and/or icon). */
  trigger: ReactNode;
  /** Accessible name of the trigger; required because the trigger may be an icon only. */
  label: string;
  align?: 'start' | 'end';
  triggerClassName?: string;
}

/** Menu button pattern: aria-haspopup/expanded, arrows/Home/End, Escape returns focus to the trigger, Tab and outside click close. */
export function Menu({ items, trigger, label, align = 'start', triggerClassName }: MenuProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pendingFocus = useRef<'first' | 'last'>('first');

  const enabledIndexes = items.flatMap((it, i) => (it.disabled === true ? [] : [i]));
  // the latest list for the effect below: it must run only when the menu opens, not on every new items array
  const enabledRef = useRef(enabledIndexes);
  enabledRef.current = enabledIndexes;

  useEffect(() => {
    if (!open) return undefined;
    const enabled = enabledRef.current;
    const idx = pendingFocus.current === 'last' ? enabled[enabled.length - 1] : enabled[0];
    if (idx !== undefined) itemRefs.current[idx]?.focus();
    const onPointerDown = (e: PointerEvent | MouseEvent): void => {
      if (e.target instanceof Node && wrapRef.current?.contains(e.target) === true) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => { document.removeEventListener('mousedown', onPointerDown); };
  }, [open]);

  const close = (returnFocus: boolean): void => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  };

  const onTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      pendingFocus.current = e.key === 'ArrowUp' ? 'last' : 'first';
      setOpen(true);
    }
  };

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const pos = enabledIndexes.findIndex((i) => itemRefs.current[i] === document.activeElement);
    const focusAt = (p: number | undefined): void => {
      const idx = p === undefined ? undefined : enabledIndexes[p];
      if (idx !== undefined) itemRefs.current[idx]?.focus();
    };
    if (e.key === 'ArrowDown') { e.preventDefault(); focusAt(enabledIndexes.length === 0 ? undefined : (pos + 1) % enabledIndexes.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); focusAt(enabledIndexes.length === 0 ? undefined : (pos <= 0 ? enabledIndexes.length : pos) - 1); }
    else if (e.key === 'Home') { e.preventDefault(); focusAt(0); }
    else if (e.key === 'End') { e.preventDefault(); focusAt(enabledIndexes.length - 1); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    else if (e.key === 'Tab') close(false);
  };

  return (
    <div ref={wrapRef} className="dz-menu-wrap">
      <button
        ref={triggerRef}
        type="button"
        id={`${id}-trigger`}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        className={cx('dz-btn', 'dz-btn-secondary', triggerClassName)}
        onClick={() => {
          pendingFocus.current = 'first';
          setOpen((o) => !o);
        }}
        onKeyDown={onTriggerKeyDown}
      >
        {trigger}
      </button>
      {open && (
        <div role="menu" id={`${id}-menu`} aria-labelledby={`${id}-trigger`} data-align={align} className="dz-menu" onKeyDown={onMenuKeyDown}>
          {items.map((item, i) => (
            <button
              key={item.id}
              ref={(el) => { itemRefs.current[i] = el; }}
              type="button"
              role="menuitem"
              tabIndex={-1}
              aria-disabled={item.disabled === true ? true : undefined}
              data-danger={item.danger === true ? true : undefined}
              className="dz-menu-item"
              onClick={() => {
                if (item.disabled === true) return;
                close(true);
                item.onSelect();
              }}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
