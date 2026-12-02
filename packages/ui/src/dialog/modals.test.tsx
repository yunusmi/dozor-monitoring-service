// @vitest-environment jsdom
// Several modals at once: order, inert, focus return, native events, StrictMode, a second React root.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from './index';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const rootOf = (name: string): HTMLElement => {
  const parent = screen.getByRole('dialog', { name }).parentElement;
  if (!parent) throw new Error('no backdrop');
  return parent;
};

describe('N3: native events of a dialog still reach document listeners (only React propagation is stopped)', () => {
  function listen(type: string, capture = false): { seen: string[]; off: () => void } {
    const seen: string[] = [];
    const fn = (e: Event): void => { seen.push(`${e.type}:${e.target instanceof HTMLElement ? e.target.id || e.target.tagName : '?'}`); };
    document.addEventListener(type, fn, capture);
    return { seen, off: () => { document.removeEventListener(type, fn, capture); } };
  }

  it.each(['keydown', 'keyup', 'click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'focusin', 'input', 'change', 'contextmenu', 'dblclick'])(
    'a %s inside the dialog reaches a bubble-phase listener on document',
    (type) => {
      render(<Dialog open onClose={() => undefined} title="T"><input id="field" aria-label="f" /></Dialog>);
      const { seen, off } = listen(type);
      const field = screen.getByLabelText('f');
      if (type === 'focusin') {
        field.blur(); // the dialog focused it when it opened: move away so that focusing it again raises a real event
        act(() => { field.focus(); });
      }
      else if (type === 'input') fireEvent.input(field, { target: { value: 'x' } });
      else if (type === 'change') fireEvent.change(field, { target: { value: 'x' } });
      else fireEvent(field, new Event(type, { bubbles: true, cancelable: true }));
      off();
      expect(seen.length).toBeGreaterThan(0);
    },
  );

  it('a document-level Ctrl+K shortcut works with the focus inside the dialog, and its preventDefault is reached', () => {
    render(<Dialog open onClose={() => undefined} title="T"><input aria-label="f" /></Dialog>);
    const onKey = (e: KeyboardEvent): void => { if (e.ctrlKey && e.key === 'k') e.preventDefault(); };
    document.addEventListener('keydown', onKey);
    const notPrevented = fireEvent.keyDown(screen.getByLabelText('f'), { key: 'k', ctrlKey: true });
    document.removeEventListener('keydown', onKey);
    expect(notPrevented).toBe(false); // the page's handler ran and cancelled the browser's own Ctrl+K
  });

  it('while the React components that render the dialog still see none of its events', () => {
    const seen: string[] = [];
    render(
      <div onKeyDown={() => seen.push('keydown')} onPointerDown={() => seen.push('pointerdown')} onFocus={() => seen.push('focus')} onClick={() => seen.push('click')}>
        <Dialog open onClose={() => undefined} title="T"><input aria-label="f" /></Dialog>
      </div>,
    );
    const f = screen.getByLabelText('f');
    fireEvent.keyDown(f, { key: 'a' });
    fireEvent.pointerDown(f);
    fireEvent.click(f);
    act(() => { f.focus(); });
    expect(seen).toEqual([]);
  });
});

describe('N4: two sibling modals closed in one commit', () => {
  function Pair() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => { setOpen(true); }}>opener</button>
        <main data-testid="page"><button>page button</button></main>
        <Dialog open={open} onClose={() => undefined} title="edit"><button onClick={() => { setOpen(false); }}>close both</button></Dialog>
        <Dialog open={open} onClose={() => undefined} title="confirm"><button>confirm</button></Dialog>
      </>
    );
  }

  it('the page is not left inert and focus goes back to the opener', () => {
    render(<Pair />);
    const opener = screen.getByText('opener');
    opener.focus();
    fireEvent.click(opener);
    const container = screen.getByTestId('page').parentElement as HTMLElement;
    expect(container.hasAttribute('inert')).toBe(true);
    fireEvent.click(screen.getByText('close both'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(container.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(opener);
    expect(document.body.style.overflow).toBe('');
  });

  it('inert attributes of elements that left <body> are forgotten, not kept forever', () => {
    const gone = document.createElement('div');
    document.body.append(gone);
    const { rerender } = render(<Dialog open onClose={() => undefined} title="a" />);
    expect(gone.hasAttribute('inert')).toBe(true);
    gone.remove();
    rerender(<Dialog open={false} onClose={() => undefined} title="a" />);
    const again = document.createElement('div');
    document.body.append(again);
    expect(again.hasAttribute('inert')).toBe(false);
    again.remove();
  });
});

describe('N5: which modal is on top', () => {
  it('a top-level dialog opened while a nested one is open is the active one, and last in <body>', () => {
    function App({ third }: { third: boolean }) {
      return (
        <>
          <Dialog open onClose={() => undefined} title="outer">
            <Dialog open onClose={() => undefined} title="nested"><button>n</button></Dialog>
          </Dialog>
          <Dialog open={third} onClose={() => undefined} title="late"><button>l</button></Dialog>
        </>
      );
    }
    const { rerender } = render(<App third={false} />);
    expect(rootOf('nested').hasAttribute('inert')).toBe(false); // the nested one is on top before
    rerender(<App third />);
    expect(rootOf('late').hasAttribute('inert')).toBe(false);
    expect(rootOf('nested').hasAttribute('inert')).toBe(true);
    expect(rootOf('outer').hasAttribute('inert')).toBe(true);
    expect(document.body.lastElementChild).toBe(rootOf('late'));
  });

  it('Escape closes the dialog that is on top, not the one that is covered', () => {
    const nested = vi.fn();
    const late = vi.fn();
    function App({ third }: { third: boolean }) {
      return (
        <>
          <Dialog open onClose={() => undefined} title="outer">
            <Dialog open onClose={nested} title="nested"><button>n</button></Dialog>
          </Dialog>
          <Dialog open={third} onClose={late} title="late"><button>l</button></Dialog>
        </>
      );
    }
    const { rerender } = render(<App third={false} />);
    rerender(<App third />);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(late).toHaveBeenCalledTimes(1);
    expect(nested).not.toHaveBeenCalled();
  });

  it('a parent and a child opened in the same render: the child is on top and paints last', () => {
    render(
      <Dialog open onClose={() => undefined} title="outer">
        <Dialog open onClose={() => undefined} title="inner"><button>i</button></Dialog>
      </Dialog>,
    );
    expect(rootOf('inner').hasAttribute('inert')).toBe(false);
    expect(rootOf('outer').hasAttribute('inert')).toBe(true);
    expect(document.body.lastElementChild).toBe(rootOf('inner'));
  });

  it('a modal of another React root, opened later, becomes the top one', () => {
    render(<Dialog open onClose={() => undefined} title="first"><button>1</button></Dialog>);
    const host = document.createElement('div');
    document.body.append(host);
    const second = createRoot(host);
    act(() => { second.render(<Dialog open onClose={() => undefined} title="second"><button>2</button></Dialog>); });
    expect(rootOf('second').hasAttribute('inert')).toBe(false);
    expect(rootOf('first').hasAttribute('inert')).toBe(true);
    act(() => { second.unmount(); });
    expect(rootOf('first').hasAttribute('inert')).toBe(false);
    host.remove();
  });
});

describe('elements added to <body> while a modal is open', () => {
  it('become inert too (a MutationObserver keeps up)', async () => {
    render(<Dialog open onClose={() => undefined} title="T" />);
    const late = document.createElement('div');
    document.body.append(late);
    await act(async () => { await Promise.resolve(); });
    expect(late.hasAttribute('inert')).toBe(true);
    late.remove();
  });

  it('the observer is gone after the last modal closes', async () => {
    const { rerender } = render(<Dialog open onClose={() => undefined} title="T" />);
    rerender(<Dialog open={false} onClose={() => undefined} title="T" />);
    const late = document.createElement('div');
    document.body.append(late);
    await act(async () => { await Promise.resolve(); });
    expect(late.hasAttribute('inert')).toBe(false);
    late.remove();
  });
});

describe('focus goes back to where it was inside the dialog', () => {
  it('after a click on the backdrop that does not close it, focus returns to the last focused field, not to the first', () => {
    vi.useFakeTimers();
    render(<Dialog open dismissOnBackdrop={false} onClose={() => undefined} title="T"><input aria-label="first" /><input aria-label="second" /></Dialog>);
    const second = screen.getByLabelText('second');
    act(() => { second.focus(); });
    act(() => { second.blur(); }); // a mouse press on the backdrop drops the focus to <body>
    act(() => { vi.advanceTimersByTime(1); });
    expect(document.activeElement).toBe(second);
  });

  it('a field that was removed falls back to the first stop', () => {
    vi.useFakeTimers();
    function Fields() {
      const [two, setTwo] = useState(true);
      return (
        <Dialog open onClose={() => undefined} title="T">
          <input aria-label="first" />
          {two && <input aria-label="second" />}
          <button onClick={() => { setTwo(false); }}>drop</button>
        </Dialog>
      );
    }
    render(<Fields />);
    act(() => { screen.getByLabelText('second').focus(); });
    act(() => { screen.getByText('drop').focus(); });
    fireEvent.click(screen.getByText('drop'));
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
  });
});

describe('StrictMode (effects run twice)', () => {
  function Wrap({ children }: { children: ReactNode }) {
    return <StrictMode>{children}</StrictMode>;
  }

  it('a dialog opens once: one scroll lock, inert on, and everything is undone on close', () => {
    document.body.style.overflow = 'scroll';
    const { rerender } = render(<Wrap><main data-testid="page" /><Dialog open onClose={() => undefined} title="T" /></Wrap>);
    const page = screen.getByTestId('page').parentElement as HTMLElement;
    expect(page.hasAttribute('inert')).toBe(true);
    expect(document.body.style.overflow).toBe('hidden');
    rerender(<Wrap><main data-testid="page" /><Dialog open={false} onClose={() => undefined} title="T" /></Wrap>);
    expect(page.hasAttribute('inert')).toBe(false);
    expect(document.body.style.overflow).toBe('scroll');
    document.body.style.overflow = '';
  });

  it('Escape still closes once', () => {
    const onClose = vi.fn();
    render(<Wrap><Dialog open onClose={onClose} title="T"><button>a</button></Dialog></Wrap>);
    fireEvent.keyDown(screen.getByText('a'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
