// @vitest-environment jsdom
// N8: Escape on a tooltip is consumed, and a dismissed tooltip does not come back by itself.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from '../dialog';
import { Tooltip } from './index';

afterEach(cleanup);

const tip = (): HTMLElement => screen.getByRole('tooltip', { hidden: true });

describe('Escape is consumed by a visible tooltip', () => {
  it('inside a dialog, the first Escape hides the tooltip and the dialog stays; the second closes the dialog', () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="T">
        <Tooltip content="Copy"><button>c</button></Tooltip>
      </Dialog>,
    );
    const btn = screen.getByText('c');
    btn.focus();
    fireEvent.focus(btn);
    expect(tip().hidden).toBe(false);
    const first = fireEvent.keyDown(btn, { key: 'Escape' });
    expect(first).toBe(false); // preventDefault: consumed
    expect(tip().hidden).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(btn, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a hidden tooltip does not take the key: Escape reaches the dialog at once', () => {
    const onClose = vi.fn();
    // an input comes first, so the dialog focuses it and the tooltip's button has neither focus nor hover: its tooltip is hidden
    render(<Dialog open onClose={onClose} title="T"><input aria-label="first" /><Tooltip content="Copy"><button>c</button></Tooltip></Dialog>);
    expect(tip().hidden).toBe(true);
    fireEvent.keyDown(screen.getByText('c'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a composing keystroke does not dismiss it', () => {
    render(<Tooltip content="Copy"><button>c</button></Tooltip>);
    fireEvent.focus(screen.getByText('c'));
    fireEvent.keyDown(screen.getByText('c'), { key: 'Escape', isComposing: true });
    expect(tip().hidden).toBe(false);
  });
});

describe('a dismissed tooltip stays dismissed until hover and focus have both left', () => {
  it('with the focus still on the trigger, moving the mouse out and back does not bring it back', () => {
    const { container } = render(<Tooltip content="Copy"><button>c</button></Tooltip>);
    const wrap = container.firstElementChild as HTMLElement;
    const btn = screen.getByText('c');
    fireEvent.focus(btn);
    fireEvent.mouseEnter(wrap);
    fireEvent.keyDown(btn, { key: 'Escape' });
    expect(tip().hidden).toBe(true);
    fireEvent.mouseLeave(wrap);
    expect(tip().hidden).toBe(true); // the focus is still there, and the user dismissed it
    fireEvent.mouseEnter(wrap);
    expect(tip().hidden).toBe(true);
  });

  it('after both have left, the next hover shows it again', () => {
    const { container } = render(<Tooltip content="Copy"><button>c</button></Tooltip>);
    const wrap = container.firstElementChild as HTMLElement;
    const btn = screen.getByText('c');
    fireEvent.focus(btn);
    fireEvent.keyDown(btn, { key: 'Escape' });
    fireEvent.blur(btn);
    fireEvent.mouseEnter(wrap);
    expect(tip().hidden).toBe(false);
  });

  it('hover only: dismiss, leave, enter shows it again', () => {
    const { container } = render(<Tooltip content="Copy"><button>c</button></Tooltip>);
    const wrap = container.firstElementChild as HTMLElement;
    fireEvent.mouseEnter(wrap);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(tip().hidden).toBe(true);
    fireEvent.mouseLeave(wrap);
    fireEvent.mouseEnter(wrap);
    expect(tip().hidden).toBe(false);
  });
});
