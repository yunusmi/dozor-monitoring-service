import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from '../internal/cx';
import './tabs.css';

export interface TabItem {
  id: string;
  label: ReactNode;
  /** Panel content, rendered only for the selected tab. */
  panel: ReactNode;
  disabled?: boolean;
}

export interface TabsProps {
  items: readonly TabItem[];
  /** id of the selected tab. */
  value: string;
  onChange: (id: string) => void;
  /** Accessible name of the tab list. */
  label: string;
  touch?: boolean;
  className?: string;
}

/** WAI-ARIA tabs with automatic activation: arrows, Home and End move and select; only the selected tab is in the Tab order. */
export function Tabs({ items, value, onChange, label, touch = false, className }: TabsProps) {
  const base = useId();
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const enabled = items.filter((i) => i.disabled !== true);
  // DOM ids are built from the position, never from the app's tab id (a space or a quote in it would break idref lists)
  const selectedIndex = items.findIndex((i) => i.id === value);
  const selected = items[selectedIndex];
  // If `value` matches nothing, the first enabled tab takes the tab stop so the list stays reachable.
  const tabStop = selected && selected.disabled !== true ? selected.id : enabled[0]?.id;

  const go = (target: TabItem | undefined): void => {
    if (!target) return;
    refs.current.get(target.id)?.focus();
    onChange(target.id);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (enabled.length === 0) return;
    const current = enabled.findIndex((i) => i.id === document.activeElement?.getAttribute('data-tab-id'));
    const from = current === -1 ? 0 : current;
    let next: TabItem | undefined;
    if (e.key === 'ArrowRight') next = enabled[(from + 1) % enabled.length];
    else if (e.key === 'ArrowLeft') next = enabled[(from - 1 + enabled.length) % enabled.length];
    else if (e.key === 'Home') next = enabled[0];
    else if (e.key === 'End') next = enabled[enabled.length - 1];
    else return;
    e.preventDefault();
    go(next);
  };

  return (
    <div className={className}>
      <div role="tablist" aria-label={label} className={cx('dz-tabs', touch && 'dz-tabs-touch')} onKeyDown={onKeyDown}>
        {items.map((item, index) => (
          <button
            key={item.id}
            ref={(el) => {
              if (el) refs.current.set(item.id, el);
              else refs.current.delete(item.id);
            }}
            type="button"
            role="tab"
            id={`${base}-tab-${index}`}
            data-tab-id={item.id}
            aria-selected={item.id === value}
            aria-controls={item.id === value && selected ? `${base}-panel-${index}` : undefined}
            tabIndex={item.id === tabStop ? 0 : -1}
            disabled={item.disabled === true}
            className="dz-tab"
            onClick={() => { onChange(item.id); }}
          >
            {item.label}
          </button>
        ))}
      </div>
      {selected && (
        <div role="tabpanel" id={`${base}-panel-${selectedIndex}`} aria-labelledby={`${base}-tab-${selectedIndex}`} tabIndex={0} className="dz-tabpanel">
          {selected.panel}
        </div>
      )}
    </div>
  );
}
