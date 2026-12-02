// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Field } from '../field';
import { RadioGroup } from '../radio';
import { Segmented } from './index';

afterEach(cleanup);

const options = [{ value: 'a', label: 'Day' }, { value: 'b', label: 'Week' }] as const;

describe('group controls inside a Field', () => {
  it('Segmented is named by the Field label and described by its hint and error', () => {
    render(
      <Field label="Range" hint="Shown on the chart" error="Pick one">
        {(c) => <Segmented {...c} options={options} value="a" onChange={() => undefined} />}
      </Field>,
    );
    const group = screen.getByRole('radiogroup', { name: 'Range' });
    const ids = (group.getAttribute('aria-describedby') ?? '').split(' ');
    expect(ids.map((id) => document.getElementById(id)?.textContent)).toEqual(['Shown on the chart', 'Pick one']);
    expect(group.getAttribute('aria-invalid')).toBe('true');
    expect(group.id).not.toBe('');
  });

  it('RadioGroup too', () => {
    render(
      <Field label="Channel" hint="Where alerts go" required>
        {(c) => <RadioGroup {...c} options={options} value="a" onChange={() => undefined} />}
      </Field>,
    );
    const group = screen.getByRole('radiogroup', { name: 'Channel' });
    expect(document.getElementById(group.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Where alerts go');
    expect(group.getAttribute('aria-required')).toBe('true');
  });

  it('without a Field the group needs its own label', () => {
    render(<Segmented label="Own" options={options} value="a" onChange={() => undefined} />);
    expect(screen.getByRole('radiogroup', { name: 'Own' })).not.toBeNull();
  });
});
