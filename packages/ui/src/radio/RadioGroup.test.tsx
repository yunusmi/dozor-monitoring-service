// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RadioGroup } from './index';

afterEach(cleanup);

const options = [{ value: 'a', label: 'Telegram' }, { value: 'b', label: 'Email' }, { value: 'c', label: 'Push', disabled: true }] as const;

describe('RadioGroup', () => {
  it('is a named radiogroup whose radios share one name and reflect the value', () => {
    render(<RadioGroup label="Channel" options={options} value="b" onChange={() => undefined} />);
    expect(screen.getByRole('radiogroup', { name: 'Channel' })).not.toBeNull();
    const radios = screen.getAllByRole<HTMLInputElement>('radio');
    expect(new Set(radios.map((r) => r.name)).size).toBe(1);
    expect(radios.map((r) => r.checked)).toEqual([false, true, false]);
    expect(radios[2]?.disabled).toBe(true);
  });

  it('reports the chosen value; a null value checks nothing', () => {
    const onChange = vi.fn();
    render(<RadioGroup label="Channel" options={options} value={null} onChange={onChange} />);
    expect(screen.getAllByRole<HTMLInputElement>('radio').some((r) => r.checked)).toBe(false);
    fireEvent.click(screen.getByRole('radio', { name: 'Email' }));
    expect(onChange).toHaveBeenCalledWith('b');
  });

  it('touch and orientation reach the markup; group-level aria goes on the group', () => {
    render(<RadioGroup label="C" options={options} value="a" onChange={() => undefined} touch orientation="horizontal" aria-describedby="d" aria-invalid />);
    const group = screen.getByRole('radiogroup');
    expect(group.className).toContain('dz-radio-group-row');
    expect(group.getAttribute('aria-describedby')).toBe('d');
    expect(group.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getAllByRole('radio')[0]?.closest('label')?.className).toContain('dz-radio-touch');
  });
});
