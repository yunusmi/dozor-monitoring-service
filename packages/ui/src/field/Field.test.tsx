// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Input } from '../input';
import { Select } from '../select';
import { Textarea } from '../textarea';
import { Field } from './index';

afterEach(cleanup);

describe('Field + controls', () => {
  it('label is bound to the control', () => {
    render(<Field label="Email">{(c) => <Input {...c} />}</Field>);
    expect(screen.getByLabelText('Email').tagName).toBe('INPUT');
  });

  it('hint and error are announced through aria-describedby, error marks aria-invalid', () => {
    render(<Field label="Pass" hint="12+ chars" error="Too short">{(c) => <Input {...c} />}</Field>);
    const input = screen.getByLabelText('Pass');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const ids = (input.getAttribute('aria-describedby') ?? '').split(' ');
    expect(ids).toHaveLength(2);
    expect(ids.map((id) => document.getElementById(id)?.textContent)).toEqual(['12+ chars', 'Too short']);
  });

  it('the error carries an icon: the state is not colour alone', () => {
    const { container } = render(<Field label="x" error="bad">{(c) => <Input {...c} />}</Field>);
    expect(container.querySelector('.dz-field-error svg')).not.toBeNull();
  });

  it('no hint, no error: no aria-describedby, no aria-invalid', () => {
    render(<Field label="x">{(c) => <Input {...c} />}</Field>);
    const input = screen.getByLabelText('x');
    expect(input.hasAttribute('aria-describedby')).toBe(false);
    expect(input.hasAttribute('aria-invalid')).toBe(false);
  });

  it('an empty-string error is not an error', () => {
    render(<Field label="x" error="">{(c) => <Input {...c} />}</Field>);
    expect(screen.getByLabelText('x').hasAttribute('aria-invalid')).toBe(false);
  });

  it('required maps to aria-required', () => {
    render(<Field label="x" required>{(c) => <Input {...c} />}</Field>);
    expect(screen.getByLabelText('x').getAttribute('aria-required')).toBe('true');
  });

  it('two fields get distinct ids', () => {
    render(<><Field label="a">{(c) => <Input {...c} />}</Field><Field label="b">{(c) => <Input {...c} />}</Field></>);
    expect(screen.getByLabelText('a').id).not.toBe(screen.getByLabelText('b').id);
  });

  it('Input forwards events and the invalid flag', () => {
    const onChange = vi.fn();
    render(<Input aria-label="n" invalid onChange={onChange} />);
    const el = screen.getByLabelText('n');
    fireEvent.change(el, { target: { value: 'a' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(el.getAttribute('aria-invalid')).toBe('true');
  });

  it('Textarea and Select are labelled controls too', () => {
    render(
      <>
        <Field label="t">{(c) => <Textarea {...c} />}</Field>
        <Field label="s">{(c) => <Select {...c}><option value="a">A</option><option value="b">B</option></Select>}</Field>
      </>,
    );
    expect(screen.getByLabelText('t').tagName).toBe('TEXTAREA');
    const sel = screen.getByLabelText<HTMLSelectElement>('s');
    fireEvent.change(sel, { target: { value: 'b' } });
    expect(sel.value).toBe('b');
  });
});
