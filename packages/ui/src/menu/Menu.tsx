import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { Check } from '@phosphor-icons/react/dist/ssr/Check';
import { cx } from '../internal/cx';
import '../button/button.css';
import './menu.css';

export interface MenuItem {
  id: string;
  label: ReactNode;
  /**
   * Runs when the item is chosen, with the click event (so a link item in a single-page app can `preventDefault()` and route itself).
   * For a link, a modified click (Ctrl/Cmd/Shift/Alt or a middle button: "open in a new tab") does not run it: the browser handles it.
   */
  onSelect?: (event: ReactMouseEvent<HTMLElement>) => void;
  /** With an href the item is a link (role="menuitem" on an <a>): real navigation. */
  href?: string;
  icon?: ReactNode;
  disabled?: boolean;
  /** Destructive action: accent text colour (the label should say so too). */
  danger?: boolean;
  /** radio / checkbox make a menuitemradio / menuitemcheckbox; `checked` is then its state and shows a check mark. */
  type?: 'item' | 'radio' | 'checkbox';
  checked?: boolean;
}

export interface MenuSeparator {
  id: string;
  type: 'separator';
}

export type MenuEntry = MenuItem | MenuSeparator;

export interface MenuProps {
  items: readonly MenuEntry[];
  /** Content of the trigger button (text and/or icon). If it is text it also names the button. */
  trigger: ReactNode;
  /** Accessible name when the trigger is an icon only; it replaces the text name, so omit it for a text trigger. */
  label?: string;
  align?: 'start' | 'end';
  /** 44px high items and trigger. */
  touch?: boolean;
  triggerClassName?: string;
}

function isSeparator(entry: MenuEntry): entry is MenuSeparator {
  return entry.type === 'separator';
}

/** Menu button pattern: aria-haspopup/expanded, arrows/Home/End, Escape returns focus to the trigger, Tab and outside click close. */
export function Menu({ items, trigger, label, align = 'start', touch = false, triggerClassName }: MenuProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLElement | null>>([]);
  const pendingFocus = useRef<'first' | 'last'>('first');

  const enabledIndexes = items.flatMap((it, i) => (isSeparator(it) || it.disabled === true ? [] : [i]));
  const enabledRef = useRef(enabledIndexes); // the effect below reads the latest list without depending on it
  enabledRef.current = enabledIndexes;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  // a column for the check mark exists only when some item can be checked (otherwise every item would be indented for nothing)
  const hasCheckable = items.some((it) => !isSeparator(it) && it.type !== undefined && it.type !== 'item');

  useEffect(() => {
    if (!open) return undefined;
    const enabled = enabledRef.current;
    // opening on the last item (ArrowUp), else on the checked item of a radio group, else on the first
    const checked = enabled.find((i) => {
      const it = itemsRef.current[i];
      return it !== undefined && !isSeparator(it) && it.checked === true;
    });
    const idx = pendingFocus.current === 'last' ? enabled[enabled.length - 1] : (checked ?? enabled[0]);
    if (idx !== undefined) itemRefs.current[idx]?.focus();
    // capture phase: a modal that stops event propagation (Dialog) must not hide the outside click from us
    const onPointerDown = (e: MouseEvent): void => {
      if (e.target instanceof Node && wrapRef.current?.contains(e.target) === true) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown, true);
    return () => { document.removeEventListener('mousedown', onPointerDown, true); };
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
    if (e.nativeEvent.isComposing) return;
    const pos = enabledIndexes.findIndex((i) => itemRefs.current[i] === document.activeElement);
    const n = enabledIndexes.length;
    const focusAt = (p: number | undefined): void => {
      const idx = p === undefined ? undefined : enabledIndexes[p];
      if (idx !== undefined) itemRefs.current[idx]?.focus();
    };
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusAt(n === 0 ? undefined : (pos + 1) % n);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      focusAt(n === 0 ? undefined : (pos <= 0 ? n : pos) - 1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      focusAt(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      focusAt(n - 1);
    } else if (e.key === 'Escape') {
      e.preventDefault(); // consumed: a dialog around the menu sees defaultPrevented and stays open
      close(true);
    } else if (e.key === 'Tab') {
      close(false);
    } else if (e.key === ' ' && document.activeElement instanceof HTMLAnchorElement) {
      e.preventDefault(); // Space activates a link item like Enter does
      document.activeElement.click();
    }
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
        className={cx('dz-btn', 'dz-btn-secondary', touch && 'dz-btn-touch', triggerClassName)}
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
          {items.map((item, i) => {
            if (isSeparator(item)) return <div key={item.id} role="separator" className="dz-menu-sep" />;
            const kind = item.type ?? 'item';
            const role = kind === 'radio' ? 'menuitemradio' : kind === 'checkbox' ? 'menuitemcheckbox' : 'menuitem';
            const disabled = item.disabled === true;
            const common = {
              role,
              tabIndex: -1,
              'aria-disabled': disabled ? true : undefined,
              'aria-checked': kind === 'item' ? undefined : item.checked === true,
              'data-danger': item.danger === true ? true : undefined,
              className: cx('dz-menu-item', touch && 'dz-menu-item-touch'),
              onClick: (e: ReactMouseEvent<HTMLElement>) => {
                if (disabled) {
                  e.preventDefault();
                  return;
                }
                const modified = e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0;
                close(item.href === undefined || !modified);
                if (item.href !== undefined && modified) return; // "open in a new tab": the browser's business
                item.onSelect?.(e);
              },
            } as const;
            const content = (
              <>
                {hasCheckable && <span className="dz-menu-check" aria-hidden="true">{item.checked === true && <Check size={14} />}</span>}
                {item.icon}
                {item.label}
              </>
            );
            return item.href !== undefined && !disabled ? (
              <a key={item.id} ref={(el) => { itemRefs.current[i] = el; }} href={item.href} {...common}>{content}</a>
            ) : (
              <button key={item.id} ref={(el) => { itemRefs.current[i] = el; }} type="button" {...common}>{content}</button>
            );
          })}
        </div>
      )}
    </div>
  );
}
