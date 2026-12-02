// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Field } from '../field';
import { Toggle } from './index';

afterEach(cleanup);

describe('Toggle', () => {
  it('is a named switch exposing its state', () => {
    render(<Toggle checked label="Mute" onChange={() => undefined} />);
    expect(screen.getByRole('switch', { name: 'Mute' }).getAttribute('aria-checked')).toBe('true');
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

  it('I11: clicking the label text toggles it, exactly once', () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} label="Mute" onChange={onChange} />);
    fireEvent.click(screen.getByText('Mute'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('clicking the switch itself toggles once too (no double toggle through the label)', () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} label="Mute" onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch'));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('is a real button, so it is focusable and Space/Enter fire click natively', () => {
    render(<Toggle checked={false} label="Mute" onChange={() => undefined} />);
    expect(screen.getByRole('switch').tagName).toBe('BUTTON');
  });

  it('disabled is really disabled', () => {
    render(<Toggle checked={false} disabled label="Mute" onChange={() => undefined} />);
    expect(screen.getByRole<HTMLButtonElement>('switch').disabled).toBe(true);
  });

  it('touch makes the row 44px high (the row, not a pseudo-element, is the hit area)', () => {
    const { container } = render(<Toggle checked label="Mute" touch onChange={() => undefined} />);
    expect(container.firstElementChild?.className).toContain('dz-toggle-touch');
  });

  it('inside a Field it takes the id and the hint/error description', () => {
    render(
      <Field label="Quiet hours" hint="Critical alerts still ring" error="Not allowed">
        {(c) => <Toggle id={c.id} aria-describedby={c['aria-describedby']} aria-invalid={c['aria-invalid']} checked label="On" onChange={() => undefined} />}
      </Field>,
    );
    const sw = screen.getByRole('switch');
    const ids = (sw.getAttribute('aria-describedby') ?? '').split(' ');
    expect(ids.map((id) => document.getElementById(id)?.textContent)).toEqual(['Critical alerts still ring', 'Not allowed']);
    expect(sw.getAttribute('aria-invalid')).toBe('true');
  });
});
