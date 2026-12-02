// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Tooltip } from './index';

afterEach(cleanup);

const tip = (): HTMLElement => screen.getByRole('tooltip', { hidden: true });

describe('Tooltip', () => {
  it('describes the child through aria-describedby and is hidden at first', () => {
    render(<Tooltip content="Copy"><button>c</button></Tooltip>);
    const btn = screen.getByRole('button');
    expect(document.getElementById(btn.getAttribute('aria-describedby') ?? '')).toBe(tip());
    expect(tip().hidden).toBe(true);
  });

  it('shows on keyboard focus and hides on blur', () => {
    render(<Tooltip content="Copy"><button>c</button></Tooltip>);
    const btn = screen.getByRole('button');
    fireEvent.focus(btn);
    expect(tip().hidden).toBe(false);
    fireEvent.blur(btn);
    expect(tip().hidden).toBe(true);
  });

  it('shows on hover and hides on leave', () => {
    const { container } = render(<Tooltip content="Copy"><button>c</button></Tooltip>);
    const wrap = container.firstElementChild as HTMLElement;
    fireEvent.mouseEnter(wrap);
    expect(tip().hidden).toBe(false);
    fireEvent.mouseLeave(wrap);
    expect(tip().hidden).toBe(true);
  });

  it('I10 hoverable: the tooltip is inside the element that tracks the pointer, so moving onto it keeps it open', () => {
    const { container } = render(<Tooltip content="Copy"><button>c</button></Tooltip>);
    const wrap = container.firstElementChild as HTMLElement;
    expect(wrap.contains(tip())).toBe(true);
    fireEvent.mouseEnter(wrap);
    fireEvent.mouseOver(tip()); // the pointer moves from the button onto the tooltip: no leave event for the wrapper
    expect(tip().hidden).toBe(false);
  });

  it('I10 hoverable (CSS): pointer events are on and no gap separates the tooltip from the trigger', () => {
    const css = readFileSync(join(process.cwd(), 'src/tooltip/tooltip.css'), 'utf8');
    expect(css).not.toMatch(/pointer-events:\s*none/);
    expect(css).toMatch(/\.dz-tooltip \{[^}]*bottom: 100%/);
    expect(css).toMatch(/\.dz-tooltip \{[^}]*padding-bottom: 6px/);
  });

  it('I10 dismissible: Escape hides it from anywhere while shown, without moving focus, until re-entered', () => {
    const { container } = render(<><Tooltip content="Copy"><button>c</button></Tooltip><button>other</button></>);
    const wrap = container.firstElementChild as HTMLElement;
    fireEvent.mouseEnter(wrap); // hover only: focus is elsewhere
    expect(tip().hidden).toBe(false);
    screen.getByText('other').focus();
    fireEvent.keyDown(screen.getByText('other'), { key: 'Escape' });
    expect(tip().hidden).toBe(true);
    expect(document.activeElement).toBe(screen.getByText('other'));
    fireEvent.mouseLeave(wrap);
    fireEvent.mouseEnter(wrap);
    expect(tip().hidden).toBe(false);
  });

  it('keeps an existing aria-describedby of the child', () => {
    render(<Tooltip content="Copy"><button aria-describedby="other">c</button></Tooltip>);
    expect(screen.getByRole('button').getAttribute('aria-describedby')?.split(' ')).toEqual(['other', tip().id]);
  });

  it('Escape does nothing while the tooltip is not shown (the key stays available to others)', () => {
    render(<Tooltip content="Copy"><button>c</button></Tooltip>);
    const notPrevented = fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(notPrevented).toBe(true);
    expect(tip().hidden).toBe(true);
  });
});
