// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Field } from '../field';
import { CodeInput, applyDigits, parsePaste } from './index';

afterEach(cleanup);

describe('applyDigits', () => {
  it('appends a digit to an empty cell and moves on', () => {
    expect(applyDigits('', 0, '4', 6)).toEqual({ value: '4', focus: 1 });
  });

  it('typing in a later empty cell appends at the end (no gaps)', () => {
    expect(applyDigits('48', 5, '2', 6)).toEqual({ value: '482', focus: 3 });
  });

  it('replaces the digit of a filled cell and keeps the rest', () => {
    expect(applyDigits('4829', 1, '7', 6)).toEqual({ value: '4729', focus: 2 });
  });

  it('typing the digit that is already there keeps the value and still moves on', () => {
    expect(applyDigits('4829', 1, '8', 6)).toEqual({ value: '4829', focus: 2 });
  });

  it('an empty input deletes that digit and shifts the rest left', () => {
    expect(applyDigits('4829', 1, '', 6)).toEqual({ value: '429', focus: 1 });
  });

  it('deleting in an empty cell changes nothing', () => {
    expect(applyDigits('48', 4, '', 6).value).toBe('48');
  });

  it('a paste of the full length replaces everything, wherever it lands', () => {
    expect(applyDigits('123456', 3, '654321', 6)).toEqual({ value: '654321', focus: 5 });
    expect(applyDigits('12', 0, '482 913', 6).value).toBe('482913');
    expect(applyDigits('12', 5, '482913', 6).value).toBe('482913');
  });

  it('a paste longer than the code is cut to the code', () => {
    expect(applyDigits('', 0, '12345678901', 6).value).toBe('123456');
  });

  it('a shorter paste overwrites from the cell on and drops non-digits', () => {
    expect(applyDigits('12', 2, '3-4', 6).value).toBe('1234');
    expect(applyDigits('1234', 1, '99', 6).value).toBe('1994'); // overwrite from the cell on: the digit after the pasted ones stays
    expect(applyDigits('123456', 2, '99', 6).value).toBe('129956');
  });

  it('a letter or a symbol deletes nothing and adds nothing (also over a filled cell)', () => {
    expect(applyDigits('4829', 1, 'a', 6)).toEqual({ value: '4829', focus: 1 });
    expect(applyDigits('4829', 1, '-', 6).value).toBe('4829');
    expect(applyDigits('', 0, 'x', 6).value).toBe('');
    expect(applyDigits('12', 2, 'ab-', 6).value).toBe('12');
    expect(applyDigits('4829', 0, ' ', 6).value).toBe('4829');
  });

  it('exactly at the boundary: the last cell accepts the sixth digit, and replaces on a seventh', () => {
    expect(applyDigits('12345', 5, '6', 6).value).toBe('123456');
    expect(applyDigits('123456', 5, '7', 6).value).toBe('123457');
  });

  it('garbage index and length do not crash or leak out of range', () => {
    expect(applyDigits('', Number.NaN, '5', 6).value).toBe('5');
    expect(applyDigits('', -3, '5', 6).value).toBe('5');
    expect(applyDigits('', 0, '123456789', 0).value).toBe('123456');
    expect(applyDigits('123456789012345', 0, '', 6).value.length).toBeLessThanOrEqual(6);
  });
});

describe('parsePaste', () => {
  it.each([
    ['482913', '482913'],
    ['482 913', '482913'],
    ['482-913', '482913'],
    ['  482913\n', '482913'],
    ['1234', '1234'],
    ['Dozor 2026: код 482913', '482913'], // the year is not a code
    ['Your code is 482913. It expires in 10 minutes', '482913'],
  ])('%j -> %j', (text, expected) => {
    expect(parsePaste(text, 6)).toBe(expected);
  });

  it.each([
    [''],
    ['   '],
    ['abc'],
    ['код: два три'],
    ['Dozor 2026: код 48291'], // no separate run of six digits
    ['codes 482913 and 123456'], // two candidates: refused rather than guessed
    ['Order 12345678'],
  ])('%j is not a code', (text) => {
    expect(parsePaste(text, 6)).toBeNull();
  });

  it('follows the length of the field', () => {
    expect(parsePaste('PIN 4821 ok', 4)).toBe('4821');
    expect(parsePaste('PIN 4821 ok', 6)).toBeNull();
  });
});

function Harness({ onComplete, initial = '' }: { onComplete?: (v: string) => void; initial?: string }) {
  const [v, setV] = useState(initial);
  return (
    <CodeInput
      value={v}
      onChange={setV}
      {...(onComplete ? { onComplete } : {})}
      label="Code"
      getDigitLabel={(i, n) => `d${i + 1}/${n}`}
    />
  );
}

function cells(): HTMLInputElement[] {
  return screen.getAllByRole<HTMLInputElement>('textbox');
}

function text(): string {
  return cells().map((c) => c.value).join('');
}

function paste(i: number, value: string): void {
  fireEvent.paste(cells()[i] as HTMLInputElement, { clipboardData: { getData: () => value } });
}

describe('CodeInput', () => {
  it('is a named group of six numeric, individually named cells; only the first offers one-time-code autofill', () => {
    render(<Harness />);
    expect(screen.getByRole('group', { name: 'Code' })).not.toBeNull();
    expect(cells()).toHaveLength(6);
    expect(cells()[2]?.getAttribute('aria-label')).toBe('d3/6');
    expect(cells()[0]?.getAttribute('inputmode')).toBe('numeric');
    expect(cells()[0]?.getAttribute('autocomplete')).toBe('one-time-code');
    expect(cells()[1]?.getAttribute('autocomplete')).toBe('off');
  });

  it('typing a digit advances focus and fills cells', () => {
    render(<Harness />);
    fireEvent.keyDown(cells()[0] as HTMLInputElement, { key: '4' });
    expect(document.activeElement).toBe(cells()[1]);
    fireEvent.keyDown(cells()[1] as HTMLInputElement, { key: '8' });
    expect(text()).toBe('48');
  });

  it('a change event (mobile keyboards) fills and advances too', () => {
    render(<Harness />);
    fireEvent.change(cells()[0] as HTMLInputElement, { target: { value: '4' } });
    expect(document.activeElement).toBe(cells()[1]);
    expect(text()).toBe('4');
  });

  it('typing the same digit into a filled cell advances (no change event is raised for it)', () => {
    render(<Harness initial="4829" />);
    const second = cells()[1] as HTMLInputElement;
    second.focus();
    fireEvent.keyDown(second, { key: '8' });
    expect(text()).toBe('4829');
    expect(document.activeElement).toBe(cells()[2]);
  });

  it('a letter typed over a digit deletes nothing and does not move', () => {
    render(<Harness initial="4829" />);
    const second = cells()[1] as HTMLInputElement;
    second.focus();
    const notPrevented = fireEvent.keyDown(second, { key: 'a' });
    expect(notPrevented).toBe(false);
    expect(text()).toBe('4829');
    expect(document.activeElement).toBe(second);
    fireEvent.change(second, { target: { value: 'a' } }); // a letter arriving by a change event (autofill, IME)
    expect(text()).toBe('4829');
  });

  it('shortcuts (ctrl+v, ctrl+a) are left to the browser', () => {
    render(<Harness initial="4829" />);
    const second = cells()[1] as HTMLInputElement;
    expect(fireEvent.keyDown(second, { key: 'v', ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(second, { key: 'a', metaKey: true })).toBe(true);
  });

  it('pasting a full code over a partly filled field replaces everything and fires onComplete once', () => {
    const onComplete = vi.fn();
    render(<Harness onComplete={onComplete} initial="12" />);
    paste(3, '482913');
    expect(text()).toBe('482913');
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith('482913');
  });

  it('pasting letters changes nothing', () => {
    render(<Harness initial="4829" />);
    paste(0, 'abc');
    expect(text()).toBe('4829');
  });

  it('a partial code does not complete', () => {
    const onComplete = vi.fn();
    render(<Harness onComplete={onComplete} />);
    paste(0, '48291');
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('Backspace on an empty cell deletes the previous digit and goes back', () => {
    render(<Harness />);
    paste(0, '48');
    const third = cells()[2] as HTMLInputElement;
    third.focus();
    fireEvent.keyDown(third, { key: 'Backspace' });
    expect(text()).toBe('4');
    expect(document.activeElement).toBe(cells()[1]);
  });

  it('arrows move between cells and stop at the ends', () => {
    render(<Harness />);
    const first = cells()[0] as HTMLInputElement;
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(cells()[1]);
  });

  it('a composing keystroke (IME) is not interpreted', () => {
    render(<Harness />);
    fireEvent.keyDown(cells()[0] as HTMLInputElement, { key: '4', isComposing: true });
    expect(text()).toBe('');
  });

  it('typing over a filled cell where the browser kept both digits keeps the new one', () => {
    render(<Harness initial="4829" />);
    fireEvent.change(cells()[1] as HTMLInputElement, { target: { value: '87' } });
    expect(text()).toBe('4729');
  });

  it('invalid marks every cell aria-invalid; a bad length falls back to six; a longer value is cut', () => {
    render(<CodeInput value="1234567890" length={0} invalid onChange={() => undefined} label="c" getDigitLabel={(i) => String(i)} />);
    expect(cells()).toHaveLength(6);
    expect(cells().every((c) => c.getAttribute('aria-invalid') === 'true')).toBe(true);
    expect(text()).toBe('123456');
  });

  it('the cell being filled carries the accent class, and no cell does when disabled', () => {
    const { rerender } = render(<CodeInput value="48" onChange={() => undefined} label="c" getDigitLabel={String} />);
    expect(cells().map((c) => c.className.includes('dz-code-cell-next'))).toEqual([false, false, true, false, false, false]);
    rerender(<CodeInput value="48" disabled onChange={() => undefined} label="c" getDigitLabel={String} />);
    expect(cells().some((c) => c.className.includes('dz-code-cell-next'))).toBe(false);
  });

  it('md is the A4 size', () => {
    render(<CodeInput value="" size="md" onChange={() => undefined} label="c" getDigitLabel={String} />);
    expect(screen.getByRole('group').className).toContain('dz-code-input-md');
  });
});

describe('CodeInput inside a Field', () => {
  function Wrapped({ error }: { error?: string }) {
    return (
      <Field label="Code from the letter" hint="6 digits" {...(error ? { error } : {})} required>
        {(c) => <CodeInput {...c} value="" onChange={() => undefined} getDigitLabel={(i, n) => `digit ${i + 1} of ${n}`} />}
      </Field>
    );
  }

  it('the Field label names the group, and the id lands on the first cell so the label points at it', () => {
    render(<Wrapped />);
    expect(screen.getByRole('group', { name: 'Code from the letter' })).not.toBeNull();
    const first = cells()[0] as HTMLInputElement;
    expect(first.id).not.toBe('');
    expect(document.querySelector(`label[for="${first.id}"]`)).not.toBeNull();
    expect(cells().filter((c) => c.id !== '')).toHaveLength(1);
  });

  it('the hint and the error are described on every cell, and the error marks them invalid', () => {
    render(<Wrapped error="Wrong code" />);
    for (const cell of cells()) {
      const ids = (cell.getAttribute('aria-describedby') ?? '').split(' ');
      expect(ids.map((id) => document.getElementById(id)?.textContent)).toEqual(['6 digits', 'Wrong code']);
      expect(cell.getAttribute('aria-invalid')).toBe('true');
      expect(cell.getAttribute('aria-required')).toBe('true');
    }
  });
});
