// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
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

  it('size and active map to classes', () => {
    render(<Avatar name="A B" size="lg" active />);
    const cls = screen.getByRole('img').className;
    expect(cls).toContain('dz-avatar-lg');
    expect(cls).toContain('dz-avatar-active');
  });
});
