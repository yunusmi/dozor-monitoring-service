// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Tooltip } from './index';

afterEach(cleanup);

describe('Tooltip', () => {
  it('describes the child through aria-describedby and is hidden at first', () => {
    render(<Tooltip content="Copy"><button>c</button></Tooltip>);
    const btn = screen.getByRole('button');
    const tip = document.getElementById(btn.getAttribute('aria-describedby') ?? '');
    expect(tip?.getAttribute('role')).toBe('tooltip');
    expect(tip?.hidden).toBe(true);
  });

  it('shows on keyboard focus and hides on blur', () => {
    render(<Tooltip content="Copy"><button>c</button></Tooltip>);
    const btn = screen.getByRole('button');
    fireEvent.focus(btn);
    expect(screen.getByRole('tooltip').hidden).toBe(false);
    fireEvent.blur(btn);
    expect(screen.getByRole('tooltip', { hidden: true }).hidden).toBe(true);
  });

  it('shows on hover and hides on leave', () => {
    const { container } = render(<Tooltip content="Copy"><button>c</button></Tooltip>);
    const wrap = container.firstElementChild as HTMLElement;
    fireEvent.mouseEnter(wrap);
    expect(screen.getByRole('tooltip').hidden).toBe(false);
    fireEvent.mouseLeave(wrap);
    expect(screen.getByRole('tooltip', { hidden: true }).hidden).toBe(true);
  });

  it('Escape dismisses without moving focus', () => {
    render(<Tooltip content="Copy"><button>c</button></Tooltip>);
    const btn = screen.getByRole('button');
    btn.focus();
    fireEvent.focus(btn);
    fireEvent.keyDown(btn, { key: 'Escape' });
    expect(screen.getByRole('tooltip', { hidden: true }).hidden).toBe(true);
    expect(document.activeElement).toBe(btn);
  });

  it('keeps an existing aria-describedby of the child', () => {
    render(<Tooltip content="Copy"><button aria-describedby="other">c</button></Tooltip>);
    expect(screen.getByRole('button').getAttribute('aria-describedby')?.split(' ')[0]).toBe('other');
    expect(screen.getByRole('button').getAttribute('aria-describedby')?.split(' ')).toHaveLength(2);
  });
});
