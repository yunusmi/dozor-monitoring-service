// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Drawer } from '../drawer';
import { Dialog } from './index';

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

describe('Dialog', () => {
  it('renders nothing while closed', () => {
    render(<Dialog open={false} onClose={() => undefined} title="T" />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is a modal dialog named by its title and described by its body', () => {
    render(<Dialog open onClose={() => undefined} title="Delete?">Really</Dialog>);
    const d = screen.getByRole('dialog', { name: 'Delete?' });
    expect(d.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(d.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Really');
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

  it('Escape calls onClose once', () => {
    const onClose = vi.fn();
    render(<Dialog open onClose={onClose} title="T"><button>a</button></Dialog>);
    fireEvent.keyDown(screen.getByText('a'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('traps Tab: from the last element to the first, and Shift+Tab backwards', () => {
    render(<Dialog open onClose={() => undefined} title="T" actions={<><button>Cancel</button><button>Save</button></>}><input aria-label="name" /></Dialog>);
    const input = screen.getByLabelText('name');
    const save = screen.getByText('Save');
    save.focus();
    fireEvent.keyDown(save, { key: 'Tab' });
    expect(document.activeElement).toBe(input);
    input.focus();
    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(save);
  });

  it('with no focusable content keeps focus on the panel', () => {
    render(<Dialog open onClose={() => undefined} title="T">text</Dialog>);
    const d = screen.getByRole('dialog');
    expect(document.activeElement).toBe(d);
    fireEvent.keyDown(d, { key: 'Tab' });
    expect(document.activeElement).toBe(d);
  });

  it('backdrop click closes, a click inside does not; dismissOnBackdrop=false ignores the backdrop', () => {
    const onClose = vi.fn();
    const { rerender } = render(<Dialog open onClose={onClose} title="T"><button>in</button></Dialog>);
    fireEvent.click(screen.getByText('in'));
    expect(onClose).not.toHaveBeenCalled();
    const backdrop = screen.getByRole('dialog').parentElement as HTMLElement;
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
    rerender(<Dialog open onClose={onClose} title="T" dismissOnBackdrop={false}><button>in</button></Dialog>);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('locks body scroll while open and restores it', () => {
    const { rerender } = render(<Dialog open onClose={() => undefined} title="T" />);
    expect(document.body.style.overflow).toBe('hidden');
    rerender(<Dialog open={false} onClose={() => undefined} title="T" />);
    expect(document.body.style.overflow).toBe('');
  });

  it('is SSR safe: server render of an open dialog does not touch document', () => {
    expect(() => renderToString(<Dialog open onClose={() => undefined} title="T" />)).not.toThrow();
    expect(renderToString(<Dialog open onClose={() => undefined} title="T" />)).toBe('');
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
});
