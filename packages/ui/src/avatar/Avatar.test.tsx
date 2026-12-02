// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Avatar, initialsOf } from './index';

afterEach(cleanup);

describe('initialsOf', () => {
  it.each([
    ['Аня Ковалёва', 'АК'],
    ['игорь савин', 'ИС'],
    ['  Dmitry   Orlov  ', 'DO'],
    ['Madonna', 'M'],
    ['Ann Marie Smith', 'AM'],
    ['', '?'],
    ['   ', '?'],
    ['😀 Smile', '😀S'],
    ['ışık İzmir', 'Iİ'],
    ['ßeta', 'S'],
  ])('%j -> %j', (name, expected) => {
    expect(initialsOf(name)).toBe(expected);
  });
});

describe('Avatar', () => {
  it('is an image with the full name as its accessible name', () => {
    render(<Avatar name="Аня Ковалёва" />);
    expect(screen.getByRole('img', { name: 'Аня Ковалёва' }).textContent).toBe('АК');
  });

  it('decorative hides it from assistive technology', () => {
    const { container } = render(<Avatar name="Аня Ковалёва" decorative />);
    expect(screen.queryByRole('img')).toBeNull();
    expect(container.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
  });

  it('size and tone map to classes; accent is the default (the handoff sidebar avatar)', () => {
    const { rerender } = render(<Avatar name="A B" size="lg" />);
    expect(screen.getByRole('img').className).toContain('dz-avatar-lg');
    expect(screen.getByRole('img').className).not.toContain('dz-avatar-neutral');
    rerender(<Avatar name="A B" tone="neutral" />);
    expect(screen.getByRole('img').className).toContain('dz-avatar-neutral');
  });

  it('initials do not depend on the runtime locale (a Turkish locale must not turn i into a dotted capital)', () => {
    const spy = vi.spyOn(String.prototype, 'toLocaleUpperCase').mockImplementation(function (this: string) { return this.replaceAll('i', 'İ'); });
    try {
      expect(initialsOf('iris ida')).toBe('II');
    } finally {
      spy.mockRestore();
    }
  });
});
