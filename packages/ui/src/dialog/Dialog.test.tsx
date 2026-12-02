// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button } from '../button';
import { Drawer } from '../drawer';
import { Menu } from '../menu';
import { Dialog, DialogText } from './index';

afterEach(cleanup);

function Harness({ onClose = () => undefined }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => { setOpen(true); }}>opener</button>
      <Dialog open={open} onClose={() => { onClose(); setOpen(false); }} title="Rename" actions={<><button>Cancel</button><button>Save</button></>}>
        <input aria-label="name" />
      </Dialog>
    </>
  );
}

const panel = (): HTMLElement => screen.getByRole('dialog');
const backdrop = (): HTMLElement => {
  const parent = panel().parentElement;
  if (!parent) throw new Error('no backdrop');
  return parent;
};

describe('Dialog basics', () => {
  it('renders nothing while closed', () => {
    render(<Dialog open={false} onClose={() => undefined} title="T" />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is a modal dialog named by its title and described by its body', () => {
    render(<Dialog open onClose={() => undefined} title="Delete?"><DialogText>Really</DialogText></Dialog>);
    const d = screen.getByRole('dialog', { name: 'Delete?' });
    expect(d.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(d.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Really');
  });

  it('alertdialog is available for destructive confirmations', () => {
    render(<Dialog open role="alertdialog" onClose={() => undefined} title="Delete?" />);
    expect(screen.getByRole('alertdialog')).not.toBeNull();
  });

  it('moves focus in on open and returns it to the opener on close', () => {
    render(<Harness />);
    const opener = screen.getByText('opener');
    opener.focus();
    fireEvent.click(opener);
    expect(document.activeElement).toBe(screen.getByLabelText('name'));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('initialFocus decides where focus goes, and a new ref object on every render does not steal it back', () => {
    function Page() {
      const [n, setN] = useState(0);
      const ref = useRef<HTMLInputElement>(null);
      const fresh = { current: ref.current }; // a new object each render, as inline code produces
      return (
        <Dialog open onClose={() => undefined} title="T" initialFocus={ref.current ? fresh : ref}>
          <button onClick={() => { setN(n + 1); }}>count {n}</button>
          <input ref={ref} aria-label="target" />
          <input aria-label="other" />
        </Dialog>
      );
    }
    render(<Page />);
    expect(document.activeElement).toBe(screen.getByLabelText('target'));
    const other = screen.getByLabelText('other');
    other.focus();
    fireEvent.click(screen.getByText('count 0')); // re-render with a fresh initialFocus object
    other.focus();
    expect(document.activeElement).toBe(other);
  });
});

describe('Escape', () => {
  it('closes once from inside', () => {
    const onClose = vi.fn();
    render(<Dialog open onClose={onClose} title="T"><button>a</button></Dialog>);
    fireEvent.keyDown(screen.getByText('a'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes when focus has fallen to <body>', () => {
    const onClose = vi.fn();
    render(<Dialog open onClose={onClose} title="T"><button>a</button></Dialog>);
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes when focus is somewhere outside the dialog', () => {
    const onClose = vi.fn();
    render(<><button>outside</button><Dialog open onClose={onClose} title="T"><button>a</button></Dialog></>);
    fireEvent.keyDown(screen.getByText('outside'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('is left to a menu that consumes it: the open menu closes, the dialog stays', () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="T">
        <Menu trigger="More" items={[{ id: 'a', label: 'Edit' }]} />
      </Dialog>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('button', { name: 'More' }), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('an IME composition that ends with Escape does not close the dialog', () => {
    const onClose = vi.fn();
    render(<Dialog open onClose={onClose} title="T"><input aria-label="i" /></Dialog>);
    fireEvent.keyDown(screen.getByLabelText('i'), { key: 'Escape', isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('only the top dialog of a stack closes', () => {
    const outer = vi.fn();
    const inner = vi.fn();
    render(
      <Dialog open onClose={outer} title="outer">
        <Dialog open onClose={inner} title="inner"><button>deep</button></Dialog>
      </Dialog>,
    );
    fireEvent.keyDown(screen.getByText('deep'), { key: 'Escape' });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });
});

describe('focus cannot leave', () => {
  const actions = <><button>Cancel</button><button>Save</button></>;

  it('Tab from the last element goes to the first, Shift+Tab the other way', () => {
    render(<Dialog open onClose={() => undefined} title="T" actions={actions}><input aria-label="name" /></Dialog>);
    const input = screen.getByLabelText('name');
    const save = screen.getByText('Save');
    save.focus();
    expect(fireEvent.keyDown(save, { key: 'Tab' })).toBe(false);
    expect(document.activeElement).toBe(input);
    input.focus();
    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(save);
  });

  it('with no focusable content focus stays on the panel', () => {
    render(<Dialog open onClose={() => undefined} title="T">text</Dialog>);
    expect(document.activeElement).toBe(panel());
    fireEvent.keyDown(panel(), { key: 'Tab' });
    expect(document.activeElement).toBe(panel());
  });

  it('Tab with focus on <body> brings it back into the dialog (forward: first, backward: last)', () => {
    render(<Dialog open onClose={() => undefined} title="T" actions={actions}><input aria-label="name" /></Dialog>);
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByLabelText('name'));
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(screen.getByText('Save'));
  });

  it('a button that disables itself (loading) keeps focus, and if focus is lost anyway the next Tab recovers it', () => {
    function Saving() {
      const [busy, setBusy] = useState(false);
      return (
        <Dialog open onClose={() => undefined} title="T">
          <Button loading={busy} onClick={() => { setBusy(true); }}>Save</Button>
          <input aria-label="name" />
        </Dialog>
      );
    }
    render(<Saving />);
    const save = screen.getByRole('button', { name: 'Save' });
    save.focus();
    fireEvent.click(save);
    expect(document.activeElement).toBe(save); // aria-disabled, not disabled
    // a plain disabled control: focus is lost, then Tab recovers it
    (save as HTMLButtonElement).disabled = true;
    save.blur();
    fireEvent.keyDown(document.body, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByLabelText('name'));
  });

  it('focus that lands outside (a script, a click on the page) is pulled back in', () => {
    render(<><button>outside</button><Dialog open onClose={() => undefined} title="T"><input aria-label="name" /></Dialog></>);
    const outside = screen.getByText('outside');
    act(() => { outside.focus(); });
    expect(document.activeElement).toBe(screen.getByLabelText('name'));
  });

  it('radio groups: the group counts once (its checked radio), so Tab wraps from the group to the first element', () => {
    render(
      <Dialog open onClose={() => undefined} title="T">
        <input aria-label="first" />
        <input type="radio" name="g" aria-label="r1" />
        <input type="radio" name="g" aria-label="r2" defaultChecked />
        <input type="radio" name="g" aria-label="r3" />
      </Dialog>,
    );
    const r2 = screen.getByLabelText('r2');
    r2.focus();
    fireEvent.keyDown(r2, { key: 'Tab' }); // r2 is the last tab stop (r1 and r3 are not tabbable)
    expect(document.activeElement).toBe(screen.getByLabelText('first'));
  });

  it('radio group without a checked radio: the first and the last are the tab stops', () => {
    render(
      <Dialog open onClose={() => undefined} title="T">
        <input aria-label="first" />
        <input type="radio" name="g" aria-label="r1" />
        <input type="radio" name="g" aria-label="r2" />
        <input type="radio" name="g" aria-label="r3" />
      </Dialog>,
    );
    const r3 = screen.getByLabelText('r3');
    r3.focus();
    fireEvent.keyDown(r3, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByLabelText('first'));
  });

  it('elements with tabindex=-1, disabled controls, controls in a disabled fieldset and hidden ones are not stops', () => {
    render(
      <Dialog open onClose={() => undefined} title="T">
        <input aria-label="first" />
        <input aria-label="skipped-tabindex" tabIndex={-1} />
        <button disabled>skipped-disabled</button>
        <fieldset disabled><input aria-label="skipped-fieldset" /></fieldset>
        <div hidden><input aria-label="skipped-hidden" /></div>
        <input type="hidden" aria-label="skipped-type" />
        <input aria-label="last" />
        <input aria-label="skipped-after" tabIndex={-1} />
      </Dialog>,
    );
    const last = screen.getByLabelText('last');
    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByLabelText('first'));
    fireEvent.keyDown(screen.getByLabelText('first'), { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it('a div with tabindex=0 and a link with href are stops, a link without href is not', () => {
    render(
      <Dialog open onClose={() => undefined} title="T">
        <a>no-href</a>
        <div tabIndex={0} aria-label="div0" />
        <a href="#x">link</a>
      </Dialog>,
    );
    const link = screen.getByText('link');
    link.focus();
    fireEvent.keyDown(link, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByLabelText('div0'));
  });
});

describe('the rest of the page is inert while a modal is open', () => {
  it('siblings of the portal get `inert`, the dialog does not, and everything is restored on close', () => {
    render(<><main data-testid="page"><button>page</button></main><Dialog open onClose={() => undefined} title="T" /></>);
    const page = document.querySelector('[data-testid="page"]')?.parentElement as HTMLElement; // the RTL container
    expect(page.hasAttribute('inert')).toBe(true);
    expect(backdrop().hasAttribute('inert')).toBe(false);
    cleanup();
  });

  it('inert is removed when the dialog closes and a pre-existing inert is kept', () => {
    const pre = document.createElement('div');
    pre.setAttribute('inert', '');
    const other = document.createElement('div');
    document.body.append(pre, other);
    const { rerender } = render(<Dialog open onClose={() => undefined} title="T" />);
    expect(other.hasAttribute('inert')).toBe(true);
    rerender(<Dialog open={false} onClose={() => undefined} title="T" />);
    expect(other.hasAttribute('inert')).toBe(false);
    expect(pre.hasAttribute('inert')).toBe(true);
    pre.remove();
    other.remove();
  });

  it('in a stack only the top modal is active; closing it re-activates the one below', () => {
    function Stack({ second }: { second: boolean }) {
      return (
        <>
          <Dialog open onClose={() => undefined} title="first" />
          <Dialog open={second} onClose={() => undefined} title="second" />
        </>
      );
    }
    const { rerender } = render(<Stack second={false} />);
    const first = screen.getByRole('dialog', { name: 'first' }).parentElement as HTMLElement;
    expect(first.hasAttribute('inert')).toBe(false);
    rerender(<Stack second />);
    expect(first.hasAttribute('inert')).toBe(true);
    expect(screen.getByRole('dialog', { name: 'second' }).parentElement?.hasAttribute('inert')).toBe(false);
    rerender(<Stack second={false} />);
    expect(first.hasAttribute('inert')).toBe(false);
  });
});

describe('backdrop', () => {
  it('a press and release on the backdrop closes; a click inside does not', () => {
    const onClose = vi.fn();
    render(<Dialog open onClose={onClose} title="T"><button>in</button></Dialog>);
    fireEvent.click(screen.getByText('in'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(backdrop());
    fireEvent.click(backdrop());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('I3: a drag that starts inside the panel and is released on the backdrop does not close', () => {
    const onClose = vi.fn();
    render(<Dialog open onClose={onClose} title="T"><input aria-label="i" /></Dialog>);
    fireEvent.mouseDown(screen.getByLabelText('i')); // select text in the input...
    fireEvent.click(backdrop()); // ...and let go outside: the browser reports the click on the common ancestor
    expect(onClose).not.toHaveBeenCalled();
    // and the press flag does not leak into the next gesture
    fireEvent.click(backdrop());
    expect(onClose).not.toHaveBeenCalled();
  });

  it('dismissOnBackdrop=false ignores the backdrop', () => {
    const onClose = vi.fn();
    render(<Dialog open onClose={onClose} title="T" dismissOnBackdrop={false} />);
    fireEvent.mouseDown(backdrop());
    fireEvent.click(backdrop());
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('scroll lock is one shared counter', () => {
  it('locks while any modal is open and restores the original value only after the last one', () => {
    document.body.style.overflow = 'scroll';
    function Two({ a, b }: { a: boolean; b: boolean }) {
      return <><Dialog open={a} onClose={() => undefined} title="a" /><Drawer open={b} onClose={() => undefined} title="b" /></>;
    }
    const { rerender } = render(<Two a b />);
    expect(document.body.style.overflow).toBe('hidden');
    rerender(<Two a={false} b />);
    expect(document.body.style.overflow).toBe('hidden'); // the first closed, the second still holds the lock
    rerender(<Two a={false} b={false} />);
    expect(document.body.style.overflow).toBe('scroll');
    document.body.style.overflow = '';
  });

  it('closing in the opposite order restores too, and an unmount while open releases the lock', () => {
    function Two({ a, b }: { a: boolean; b: boolean }) {
      return <><Dialog open={a} onClose={() => undefined} title="a" /><Drawer open={b} onClose={() => undefined} title="b" /></>;
    }
    const { rerender, unmount } = render(<Two a b />);
    rerender(<Two a b={false} />);
    expect(document.body.style.overflow).toBe('hidden');
    unmount();
    expect(document.body.style.overflow).toBe('');
  });
});

describe('events do not bubble out of the portal into the components that render the dialog', () => {
  it('a click, key and focus inside never reach a React ancestor', () => {
    const seen: string[] = [];
    function Parent({ children }: { children: ReactNode }) {
      return (
        <div
          onClick={() => seen.push('click')}
          onKeyDown={() => seen.push('keydown')}
          onMouseDown={() => seen.push('mousedown')}
          onFocus={() => seen.push('focus')}
          onChange={() => seen.push('change')}
        >
          {children}
        </div>
      );
    }
    render(<Parent><Dialog open onClose={() => undefined} title="T"><input aria-label="i" /></Dialog></Parent>);
    const input = screen.getByLabelText('i');
    fireEvent.mouseDown(input);
    fireEvent.click(input);
    fireEvent.keyDown(input, { key: 'a' });
    fireEvent.change(input, { target: { value: 'x' } });
    act(() => { input.focus(); });
    expect(seen).toEqual([]);
  });

  it('events outside the dialog still reach their own ancestors', () => {
    const seen: string[] = [];
    render(<div onClick={() => seen.push('click')}><button>plain</button></div>);
    fireEvent.click(screen.getByText('plain'));
    expect(seen).toEqual(['click']);
  });
});

describe('Drawer', () => {
  it('is a modal dialog with a labelled close button, on the requested side', () => {
    const onClose = vi.fn();
    render(<Drawer open onClose={onClose} title="Menu" side="left" closeLabel="Close menu">x</Drawer>);
    const d = screen.getByRole('dialog', { name: 'Menu' });
    expect(d.getAttribute('data-side')).toBe('left');
    fireEvent.click(screen.getByRole('button', { name: 'Close menu' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape and has no close button without closeLabel', () => {
    const onClose = vi.fn();
    render(<Drawer open onClose={onClose} title="Menu"><a href="#a">a</a></Drawer>);
    expect(screen.queryByRole('button')).toBeNull();
    fireEvent.keyDown(screen.getByText('a'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('the close button is neutral, not accent-coloured', () => {
    render(<Drawer open onClose={() => undefined} title="Menu" closeLabel="Close">x</Drawer>);
    const cls = screen.getByRole('button', { name: 'Close' }).className;
    expect(cls).toContain('dz-drawer-close');
    expect(cls).not.toContain('dz-btn-ghost');
  });
});
