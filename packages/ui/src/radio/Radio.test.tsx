// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Radio } from './index';

afterEach(cleanup);

describe('Radio', () => {
  it('is a labelled native radio; checking one unchecks its group', () => {
    render(<><Radio name="g" label="A" defaultChecked /><Radio name="g" label="B" /></>);
    fireEvent.click(screen.getByRole('radio', { name: 'B' }));
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'A' }).checked).toBe(false);
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'B' }).checked).toBe(true);
  });

  it('disabled is really disabled (browsers never click it; jsdom still dispatches synthetic clicks)', () => {
    render(<Radio name="g" label="A" disabled />);
    expect(screen.getByRole<HTMLInputElement>('radio').disabled).toBe(true);
  });

  it('the dot is decorative', () => {
    const { container } = render(<Radio name="g" label="A" />);
    expect(container.querySelector('.dz-radio-dot')?.getAttribute('aria-hidden')).toBe('true');
  });
});
