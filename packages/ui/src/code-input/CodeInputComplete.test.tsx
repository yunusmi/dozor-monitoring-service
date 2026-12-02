// @vitest-environment jsdom
// N6: onComplete submits a code. It must fire once per code, never once per keystroke.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodeInput } from './index';

afterEach(cleanup);

function Harness({ initial = '', onComplete, withLabel = false }: { initial?: string; onComplete: (v: string) => void; withLabel?: boolean }) {
  const [v, setV] = useState(initial);
  return (
    <CodeInput
      value={v}
      onChange={setV}
      onComplete={onComplete}
      label="Code"
      getDigitLabel={(i, n) => `d${i + 1}/${n}`}
      {...(withLabel ? { getValueLabel: (value: string, total: number) => `entered ${value.length} of ${total}: ${value}` } : {})}
    />
  );
}

const cells = (): HTMLInputElement[] => screen.getAllByRole<HTMLInputElement>('textbox');
const text = (): string => cells().map((c) => c.value).join('');
const paste = (i: number, value: string): void => { fireEvent.paste(cells()[i] as HTMLInputElement, { clipboardData: { getData: () => value } }); };
const type = (i: number, key: string, repeat = false): void => { fireEvent.keyDown(cells()[i] as HTMLInputElement, { key, repeat }); };

describe('onComplete fires on the transition to complete only', () => {
  it('typing a code digit by digit completes once, on the sixth digit', () => {
    const onComplete = vi.fn();
    render(<Harness onComplete={onComplete} />);
    for (const [i, d] of [...'482913'].entries()) {
      type(i, d);
      expect(onComplete).toHaveBeenCalledTimes(i === 5 ? 1 : 0);
    }
    expect(onComplete).toHaveBeenCalledWith('482913');
  });

  it('typing a new code over a rejected one does not submit a wrong code for every digit', () => {
    const onComplete = vi.fn();
    render(<Harness initial="111111" onComplete={onComplete} />);
    for (const [i, d] of [...'482913'].entries()) type(i, d);
    expect(text()).toBe('482913');
    expect(onComplete).not.toHaveBeenCalled(); // the field was already complete: editing is not submitting
  });

  it('after a digit is deleted the code completes again when it is whole', () => {
    const onComplete = vi.fn();
    render(<Harness initial="482913" onComplete={onComplete} />);
    fireEvent.change(cells()[3] as HTMLInputElement, { target: { value: '' } });
    expect(text()).toBe('48213');
    expect(onComplete).not.toHaveBeenCalled();
    type(5, '3');
    expect(text()).toBe('482133');
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('a held key (repeat) is one keystroke, not many: the repeats land on the next cells and must not fill them', () => {
    const onComplete = vi.fn();
    render(<Harness initial="1234" onComplete={onComplete} />);
    type(4, '5'); // the first press fills cell 4 and moves on
    type(5, '5', true); // the key repeat arrives on the next cell
    type(5, '5', true);
    expect(text()).toBe('12345');
    expect(onComplete).not.toHaveBeenCalled();
    type(5, '6'); // a real press
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('a repeat on an empty field adds nothing', () => {
    render(<Harness onComplete={() => undefined} />);
    type(0, '4', true);
    expect(text()).toBe('');
  });

  it('pasting a whole code completes, also over a complete field and also the same code again', () => {
    const onComplete = vi.fn();
    render(<Harness initial="111111" onComplete={onComplete} />);
    paste(0, '482913');
    expect(onComplete).toHaveBeenCalledTimes(1);
    paste(2, '482 913'); // the same code once more (the first attempt was rejected and the user pastes again)
    expect(onComplete).toHaveBeenCalledTimes(2);
    expect(text()).toBe('482913');
  });

  it('autofill of the whole code into one cell is a whole-code replace', () => {
    const onComplete = vi.fn();
    render(<Harness initial="111111" onComplete={onComplete} />);
    fireEvent.change(cells()[0] as HTMLInputElement, { target: { value: '482913' } });
    expect(text()).toBe('482913');
    expect(onComplete).toHaveBeenCalledTimes(1);
  });
});

describe('what a paste may do', () => {
  it('a whole message does not become a code made of the digits of its words', () => {
    const onComplete = vi.fn();
    render(<Harness initial="48" onComplete={onComplete} />);
    paste(0, 'Dozor 2026: код 4829 and later 13');
    expect(text()).toBe('48');
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('a message with one separate six-digit run gives that run', () => {
    const onComplete = vi.fn();
    render(<Harness onComplete={onComplete} />);
    paste(0, 'Dozor 2026: код 482913');
    expect(text()).toBe('482913');
    expect(onComplete).toHaveBeenCalledWith('482913');
  });

  it('a short paste overwrites from the cell on and keeps the digits after it', () => {
    render(<Harness initial="123456" onComplete={() => undefined} />);
    paste(2, '99');
    expect(text()).toBe('129956');
  });
});

describe('the value is announced', () => {
  it('through a polite live region that says the whole value after a paste', () => {
    render(<Harness onComplete={() => undefined} withLabel />);
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toBe('');
    paste(0, '4829');
    expect(region.textContent).toBe('entered 4 of 6: 4829');
    paste(0, '482913');
    expect(region.textContent).toBe('entered 6 of 6: 482913');
  });

  it('without getValueLabel there is no live region', () => {
    render(<Harness onComplete={() => undefined} />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
