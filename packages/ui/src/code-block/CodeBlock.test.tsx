// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeBlock } from './index';

function setClipboard(writeText: ((t: string) => Promise<void>) | undefined): void {
  Object.defineProperty(navigator, 'clipboard', { value: writeText ? { writeText } : undefined, configurable: true });
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); setClipboard(undefined); });

const props = { code: 'curl -fsS https://x', label: 'Install', copyLabel: 'Copy', copiedLabel: 'Copied' } as const;

describe('CodeBlock', () => {
  it('shows the code in a focusable named region', () => {
    render(<CodeBlock {...props} />);
    const region = screen.getByRole('region', { name: 'Install' });
    expect(region.textContent).toBe('curl -fsS https://x');
    expect(region.getAttribute('tabindex')).toBe('0');
  });

  it('copies exactly the code, announces it, then resets after the timeout', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    setClipboard(writeText);
    render(<CodeBlock {...props} copiedMs={1000} />);
    await act(() => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })); return Promise.resolve(); });
    expect(writeText).toHaveBeenCalledWith('curl -fsS https://x');
    // announced once: the live region says it, the button keeps its name
    expect(screen.getByRole('button', { name: 'Copy' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Copied');
    act(() => { vi.advanceTimersByTime(999); });
    expect(screen.getByRole('status').textContent).toBe('Copied');
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('reports a refusing clipboard and does not claim success', async () => {
    const err = new Error('denied');
    setClipboard(() => Promise.reject(err));
    const onCopyError = vi.fn();
    render(<CodeBlock {...props} onCopyError={onCopyError} />);
    await act(() => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })); return Promise.resolve(); });
    expect(onCopyError).toHaveBeenCalledWith(err);
    expect(screen.getByRole('button', { name: 'Copy' })).not.toBeNull();
  });

  it('reports a missing clipboard API', async () => {
    setClipboard(undefined);
    const onCopyError = vi.fn();
    render(<CodeBlock {...props} onCopyError={onCopyError} />);
    await act(() => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })); return Promise.resolve(); });
    expect(onCopyError).toHaveBeenCalledTimes(1);
  });

  it('a missing clipboard without a handler does not throw', async () => {
    setClipboard(undefined);
    render(<CodeBlock {...props} />);
    await act(() => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })); return Promise.resolve(); });
    expect(screen.getByRole('button', { name: 'Copy' })).not.toBeNull();
  });
});
