// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Checkbox } from './index';

afterEach(cleanup);

describe('Checkbox', () => {
  it('is a labelled native checkbox and toggles', () => {
    const onChange = vi.fn();
    render(<Checkbox label="Copy rules" onChange={onChange} />);
    const box = screen.getByRole('checkbox', { name: 'Copy rules' });
    fireEvent.click(box);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect((box as HTMLInputElement).checked).toBe(true);
  });

  it('draws a check mark and a dash as shapes, hidden from assistive tech', () => {
    const { container } = render(<Checkbox label="x" defaultChecked />);
    expect(container.querySelector('.dz-check-box')?.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelector('.dz-check-on')).not.toBeNull();
  });

  it('indeterminate is the DOM property (the native mixed state), without a conflicting aria-checked', () => {
    render(<Checkbox label="all" indeterminate />);
    const box = screen.getByRole<HTMLInputElement>('checkbox');
    expect(box.indeterminate).toBe(true);
    expect(box.hasAttribute('aria-checked')).toBe(false);
  });

  it('indeterminate is controlled: a click does not clear it, the parent does', () => {
    const { rerender } = render(<Checkbox label="all" indeterminate onChange={() => undefined} />);
    const box = screen.getByRole<HTMLInputElement>('checkbox');
    fireEvent.click(box); // the browser clears the property on click
    expect(box.indeterminate).toBe(true);
    rerender(<Checkbox label="all" indeterminate={false} onChange={() => undefined} />);
    expect(box.indeterminate).toBe(false);
  });

  it('touch makes the row 44px high', () => {
    const { container } = render(<Checkbox label="x" touch />);
    expect(container.firstElementChild?.className).toContain('dz-check-touch');
  });

  it('disabled is really disabled', () => {
    render(<Checkbox label="x" disabled />);
    expect(screen.getByRole<HTMLInputElement>('checkbox').disabled).toBe(true);
  });

  it('forwards a ref object', () => {
    const ref = { current: null as HTMLInputElement | null };
    render(<Checkbox label="x" ref={ref} />);
    expect(ref.current?.type).toBe('checkbox');
  });
});
