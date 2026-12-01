// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOAST_DURATION_MS, ToastProvider, useToast } from './index';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

function Trigger({ text = 'Saved' }: { text?: string }) {
  const toast = useToast();
  return <button onClick={() => { toast.show(text); }}>go</button>;
}

describe('Toast', () => {
  it('lasts 2.4 s', () => {
    expect(TOAST_DURATION_MS).toBe(2400);
  });

  it('the live region exists before any message', () => {
    render(<ToastProvider><span /></ToastProvider>);
    expect(screen.getByRole('status').getAttribute('aria-live')).toBe('polite');
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('shows the message and removes it after exactly 2.4 s (not before)', () => {
    render(<ToastProvider><Trigger /></ToastProvider>);
    fireEvent.click(screen.getByText('go'));
    expect(screen.getByRole('status').textContent).toBe('Saved');
    act(() => { vi.advanceTimersByTime(2399); });
    expect(screen.getByRole('status').textContent).toBe('Saved');
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('a second message replaces the first and restarts the timer', () => {
    render(<ToastProvider><Trigger text="one" /><Trigger text="two" /></ToastProvider>);
    const [a, b] = screen.getAllByText('go');
    fireEvent.click(a as HTMLElement);
    act(() => { vi.advanceTimersByTime(2000); });
    fireEvent.click(b as HTMLElement);
    expect(screen.getByRole('status').textContent).toBe('two');
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByRole('status').textContent).toBe('two');
    act(() => { vi.advanceTimersByTime(400); });
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('an empty message is ignored', () => {
    render(<ToastProvider><Trigger text="" /></ToastProvider>);
    fireEvent.click(screen.getByText('go'));
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('a nonsense duration falls back to 2.4 s instead of sticking forever', () => {
    render(<ToastProvider durationMs={Number.NaN}><Trigger /></ToastProvider>);
    fireEvent.click(screen.getByText('go'));
    act(() => { vi.advanceTimersByTime(2400); });
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('unmount clears the timer (no state update after unmount)', () => {
    const { unmount } = render(<ToastProvider><Trigger /></ToastProvider>);
    fireEvent.click(screen.getByText('go'));
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('useToast outside the provider fails loudly', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(<Trigger />)).toThrow(/ToastProvider/);
    spy.mockRestore();
  });
});
