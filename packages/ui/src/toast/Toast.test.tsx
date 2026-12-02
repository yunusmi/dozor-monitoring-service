// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from '../dialog';
import { TOAST_DURATION_MS, TOAST_MAX_VISIBLE, ToastProvider, useToast } from './index';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

function Trigger({ text = 'Saved' }: { text?: string }) {
  const toast = useToast();
  return <button onClick={() => { toast.show(text); }}>go</button>;
}

const region = (): HTMLElement => screen.getByRole('status');
const toasts = (): string[] => Array.from(region().querySelectorAll('.dz-toast')).map((t) => t.textContent ?? '');

describe('Toast', () => {
  it('lasts 2.4 s and shows at most three', () => {
    expect(TOAST_DURATION_MS).toBe(2400);
    expect(TOAST_MAX_VISIBLE).toBe(3);
  });

  it('the live region exists before any message and sits in <body> (portal), so a modal can leave it active', () => {
    render(<ToastProvider><span /></ToastProvider>);
    expect(region().getAttribute('aria-live')).toBe('polite');
    expect(region().textContent).toBe('');
    expect(region().parentElement).toBe(document.body);
    expect(region().hasAttribute('data-dz-always-active')).toBe(true);
  });

  it('shows the message with a decorative check icon and removes it after exactly 2.4 s (not before)', () => {
    render(<ToastProvider><Trigger /></ToastProvider>);
    fireEvent.click(screen.getByText('go'));
    expect(toasts()).toEqual(['Saved']);
    expect(region().querySelector('.dz-toast-icon')?.getAttribute('aria-hidden')).toBe('true');
    act(() => { vi.advanceTimersByTime(2399); });
    expect(toasts()).toEqual(['Saved']);
    act(() => { vi.advanceTimersByTime(1); });
    expect(toasts()).toEqual([]);
  });

  it('a second toast does not drop the first: both stay, each for its own 2.4 s', () => {
    render(<ToastProvider><Trigger text="one" /><Trigger text="two" /></ToastProvider>);
    const [a, b] = screen.getAllByText('go');
    fireEvent.click(a as HTMLElement);
    act(() => { vi.advanceTimersByTime(1000); });
    fireEvent.click(b as HTMLElement);
    expect(toasts().sort()).toEqual(['one', 'two']);
    act(() => { vi.advanceTimersByTime(1400); }); // 2400 since the first
    expect(toasts()).toEqual(['two']);
    act(() => { vi.advanceTimersByTime(1000); }); // 2400 since the second
    expect(toasts()).toEqual([]);
  });

  it('a newer toast beyond the limit pushes the oldest out', () => {
    render(<ToastProvider maxVisible={2}><Trigger text="a" /><Trigger text="b" /><Trigger text="c" /></ToastProvider>);
    for (const b of screen.getAllByText('go')) fireEvent.click(b);
    expect(toasts().sort()).toEqual(['b', 'c']);
  });

  it('an empty message is ignored', () => {
    render(<ToastProvider><Trigger text="" /></ToastProvider>);
    fireEvent.click(screen.getByText('go'));
    expect(toasts()).toEqual([]);
  });

  it.each([Number.NaN, 0, -5, Number.POSITIVE_INFINITY])('a nonsense duration %s falls back to 2.4 s instead of sticking forever', (d) => {
    render(<ToastProvider durationMs={d}><Trigger /></ToastProvider>);
    fireEvent.click(screen.getByText('go'));
    act(() => { vi.advanceTimersByTime(2400); });
    expect(toasts()).toEqual([]);
  });

  it('unmount clears every timer (no state update after unmount)', () => {
    const { unmount } = render(<ToastProvider><Trigger /></ToastProvider>);
    fireEvent.click(screen.getByText('go'));
    fireEvent.click(screen.getByText('go'));
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('useToast outside the provider fails loudly', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(<Trigger />)).toThrow(/ToastProvider/);
    spy.mockRestore();
  });

  it('a toast raised from inside an open dialog stays in the accessibility tree (the region is not made inert)', () => {
    render(
      <ToastProvider>
        <Dialog open onClose={() => undefined} title="t"><Trigger /></Dialog>
      </ToastProvider>,
    );
    fireEvent.click(screen.getByText('go'));
    expect(region().hasAttribute('inert')).toBe(false);
    expect(toasts()).toEqual(['Saved']);
  });
});
