// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Segmented } from './index';

afterEach(cleanup);

const options = [
  { value: 'a', label: 'Day' },
  { value: 'b', label: 'Week' },
  { value: 'c', label: 'Month', disabled: true },
] as const;

describe('Segmented', () => {
  it('is a named radiogroup with the current value checked', () => {
    render(<Segmented label="Range" options={options} value="b" onChange={() => undefined} />);
    expect(screen.getByRole('radiogroup', { name: 'Range' })).not.toBeNull();
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Week' }).checked).toBe(true);
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Day' }).checked).toBe(false);
  });

  it('reports the chosen value', () => {
    const onChange = vi.fn();
    render(<Segmented label="Range" options={options} value="a" onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Week' }));
    expect(onChange).toHaveBeenCalledWith('b');
  });

  it('marks a disabled option disabled (browsers never click it)', () => {
    render(<Segmented label="Range" options={options} value="a" onChange={() => undefined} />);
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Month' }).disabled).toBe(true);
  });

  it('radios share one name, so the arrow keys move inside the group', () => {
    render(<Segmented label="Range" options={options} value="a" onChange={() => undefined} />);
    const names = new Set(screen.getAllByRole('radio').map((r) => r.getAttribute('name')));
    expect(names.size).toBe(1);
  });
});
