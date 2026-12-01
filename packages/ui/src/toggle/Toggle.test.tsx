// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Toggle } from './index';

afterEach(cleanup);

describe('Toggle', () => {
  it('is a named switch exposing its state', () => {
    render(<Toggle checked label="Mute" onChange={() => undefined} />);
    const sw = screen.getByRole('switch', { name: 'Mute' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
  });

  it('asks for the opposite value on click', () => {
    const onChange = vi.fn();
    const { rerender } = render(<Toggle checked={false} label="Mute" onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch'));
    expect(onChange).toHaveBeenLastCalledWith(true);
    rerender(<Toggle checked label="Mute" onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch'));
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it('is a real button, so it is focusable and Space/Enter fire click natively', () => {
    render(<Toggle checked={false} label="Mute" onChange={() => undefined} />);
    expect(screen.getByRole('switch').tagName).toBe('BUTTON');
  });

  it('disabled does not change', () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} disabled label="Mute" onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch'));
    expect(onChange).not.toHaveBeenCalled();
  });
});
