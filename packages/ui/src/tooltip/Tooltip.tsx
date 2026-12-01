import { cloneElement, useEffect, useId, useState, type ReactElement, type ReactNode } from 'react';
import './tooltip.css';

export interface TooltipProps {
  content: ReactNode;
  /** One focusable element; it receives aria-describedby. */
  children: ReactElement<{ 'aria-describedby'?: string | undefined }>;
}

/**
 * WCAG 1.4.13: shown on hover and on keyboard focus; hoverable (the pointer can move onto the tooltip, which is a descendant of the
 * wrapper and touches the trigger without a gap); dismissible (Escape, from anywhere while it is shown, without moving focus);
 * persistent (stays until hover or focus leaves). A description, never the only name of a control.
 */
export function Tooltip({ content, children }: TooltipProps) {
  const id = useId();
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const visible = (hover || focus) && !dismissed;
  const existing = children.props['aria-describedby'];

  useEffect(() => {
    if (!visible) return undefined;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setDismissed(true);
    };
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('keydown', onKey, true); };
  }, [visible]);

  return (
    <span
      className="dz-tooltip-wrap"
      onMouseEnter={() => { setHover(true); setDismissed(false); }}
      onMouseLeave={() => { setHover(false); setDismissed(false); }}
      onFocus={() => { setFocus(true); setDismissed(false); }}
      onBlur={() => { setFocus(false); setDismissed(false); }}
    >
      {cloneElement(children, { 'aria-describedby': existing ? `${existing} ${id}` : id })}
      <span role="tooltip" id={id} className="dz-tooltip" hidden={!visible}>
        <span className="dz-tooltip-box">{content}</span>
      </span>
    </span>
  );
}
