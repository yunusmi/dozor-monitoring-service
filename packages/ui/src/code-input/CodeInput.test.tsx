// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodeInput, applyDigits } from './index';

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

  it('empty input deletes that digit and shifts the rest left', () => {
    expect(applyDigits('4829', 1, '', 6)).toEqual({ value: '429', focus: 1 });
  });

  it('deleting in an empty cell changes nothing', () => {
    expect(applyDigits('48', 4, '', 6).value).toBe('48');
  });

  it('paste overwrites from the cell, drops non-digits and never exceeds the length', () => {
    expect(applyDigits('', 0, '482 913-77', 6)).toEqual({ value: '482913', focus: 5 });
    expect(applyDigits('12', 2, '3456789', 6).value).toBe('123456');
  });

  it('letters and symbols are ignored', () => {
    expect(applyDigits('12', 2, 'ab-', 6).value).toBe('12');
    expect(applyDigits('', 0, 'x', 6).value).toBe('');
  });

  it('exactly at the boundary: the last cell accepts the sixth digit, a seventh is dropped', () => {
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

function Harness({ onComplete }: { onComplete?: (v: string) => void }) {
  const [v, setV] = useState('');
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

  it('typing advances focus and fills cells', () => {
    render(<Harness />);
    fireEvent.change(cells()[0] as HTMLInputElement, { target: { value: '4' } });
    expect(document.activeElement).toBe(cells()[1]);
    fireEvent.change(cells()[1] as HTMLInputElement, { target: { value: '8' } });
    expect(cells().map((c) => c.value).join('')).toBe('48');
  });

  it('pasting a full code fills everything and fires onComplete once', () => {
    const onComplete = vi.fn();
    render(<Harness onComplete={onComplete} />);
    fireEvent.paste(cells()[0] as HTMLInputElement, { clipboardData: { getData: () => '482913' } });
    expect(cells().map((c) => c.value).join('')).toBe('482913');
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith('482913');
  });

  it('a partial code does not complete', () => {
    const onComplete = vi.fn();
    render(<Harness onComplete={onComplete} />);
    fireEvent.paste(cells()[0] as HTMLInputElement, { clipboardData: { getData: () => '48291' } });
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('Backspace on an empty cell deletes the previous digit and goes back', () => {
    render(<Harness />);
    fireEvent.paste(cells()[0] as HTMLInputElement, { clipboardData: { getData: () => '48' } });
    const third = cells()[2] as HTMLInputElement;
    third.focus();
    fireEvent.keyDown(third, { key: 'Backspace' });
    expect(cells().map((c) => c.value).join('')).toBe('4');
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

  it('typing over a filled cell where the browser kept both digits keeps the new one', () => {
    render(<Harness />);
    fireEvent.paste(cells()[0] as HTMLInputElement, { clipboardData: { getData: () => '4829' } });
    fireEvent.change(cells()[1] as HTMLInputElement, { target: { value: '87' } });
    expect(cells().map((c) => c.value).join('')).toBe('4729');
  });

  it('invalid marks every cell aria-invalid; a bad length falls back to six; a longer value is cut', () => {
    render(<CodeInput value="1234567890" length={0} invalid onChange={() => undefined} label="c" getDigitLabel={(i) => String(i)} />);
    expect(cells()).toHaveLength(6);
    expect(cells().every((c) => c.getAttribute('aria-invalid') === 'true')).toBe(true);
    expect(cells().map((c) => c.value).join('')).toBe('123456');
  });
});
