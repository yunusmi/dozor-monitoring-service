// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Tag } from './index';

afterEach(cleanup);

describe('Tag', () => {
  it.each(['accent', 'accent-2', 'neutral', 'outline'] as const)('variant %s', (v) => {
    render(<Tag variant={v}>x</Tag>);
    expect(screen.getByText('x').className).toContain(`dz-tag-${v}`);
  });

  it('is neutral by default (quiet unless it marks a problem)', () => {
    render(<Tag>x</Tag>);
    expect(screen.getByText('x').className).toContain('dz-tag-neutral');
  });
});
