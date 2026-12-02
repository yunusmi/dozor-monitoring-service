import { cloneElement, useId, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react';
import './tooltip.css';

export interface TooltipProps {
  content: ReactNode;
  /** One focusable element; it receives aria-describedby. */
  children: ReactElement<{ 'aria-describedby'?: string | undefined }>;
}

/** Shows on hover and on keyboard focus, hides on blur, mouse leave and Escape. A description, never the only name of a control. */
export function Tooltip({ content, children }: TooltipProps) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  const existing = children.props['aria-describedby'];
  return (
    <span
      className="dz-tooltip-wrap"
      onMouseEnter={() => { setVisible(true); }}
      onMouseLeave={() => { setVisible(false); }}
      onFocus={() => { setVisible(true); }}
      onBlur={() => { setVisible(false); }}
      onKeyDown={(e: KeyboardEvent<HTMLSpanElement>) => {
        if (e.key === 'Escape' && visible) {
          e.stopPropagation();
          setVisible(false);
        }
      }}
    >
      {cloneElement(children, { 'aria-describedby': existing ? `${existing} ${id}` : id })}
      <span role="tooltip" id={id} className="dz-tooltip" hidden={!visible}>{content}</span>
    </span>
  );
}
