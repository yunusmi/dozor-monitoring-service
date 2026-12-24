// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DozorLogo, DozorMark, MARK_PATH } from './index';

afterEach(cleanup);

const BRAND = join(process.cwd(), '../../design_handoffs/dozor-brand/svg');

describe('DozorMark', () => {
  it('draws the D of the brand sources (geometry is not redrawn)', () => {
    for (const file of ['mark-on-dark.svg', 'mark-small-on-dark.svg', 'favicon-ok.svg']) {
      expect(readFileSync(join(BRAND, file), 'utf8')).toContain(`d="${MARK_PATH}"`);
    }
  });

  it('is decoration without a label and an image with one', () => {
    const { container } = render(<><DozorMark /><DozorMark label="Dozor" /></>);
    expect(container.querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(1);
    expect(screen.getByRole('img', { name: 'Dozor' })).toBeTruthy();
  });

  it('up to 24 px: the small geometry (stroke 7, dot at 32, no glow); larger: stroke 5, dot at 30, glow', () => {
    const { container } = render(<><DozorMark size={16} /><DozorMark size={32} /></>);
    const [small, large] = Array.from(container.querySelectorAll('svg'));
    expect(small?.querySelector('path')?.getAttribute('stroke-width')).toBe('7');
    expect(small?.querySelector('circle')?.getAttribute('cx')).toBe('32');
    expect(small?.querySelector('filter')).toBeNull();
    expect(large?.querySelector('path')?.getAttribute('stroke-width')).toBe('5');
    expect(large?.querySelector('circle')?.getAttribute('cx')).toBe('30');
    const id = large?.querySelector('filter')?.id ?? '';
    expect(large?.querySelector('circle')?.getAttribute('filter')).toBe(`url(#${id})`);
  });

  it('states: ok and offline have no glow, incident has the larger accent dot', () => {
    const { container } = render(<><DozorMark size={32} status="ok" /><DozorMark size={32} status="offline" /><DozorMark size={32} status="incident" /></>);
    const [ok, off, incident] = Array.from(container.querySelectorAll('svg'));
    expect(ok?.getAttribute('class')).toContain('dz-mark-ok');
    expect(ok?.querySelector('filter')).toBeNull();
    expect(off?.querySelector('filter')).toBeNull();
    expect(incident?.querySelector('circle')?.getAttribute('r')).toBe('6');
  });

  it('two marks on a page do not share a filter id', () => {
    const { container } = render(<><DozorMark size={40} /><DozorLogo /></>);
    const ids = Array.from(container.querySelectorAll('filter')).map((f) => f.id);
    expect(new Set(ids).size).toBe(2);
  });

  it('css: body is --color-text, dot is --color-accent, states take the README colours, light theme has no glow', () => {
    const css = readFileSync(join(process.cwd(), 'src/brand/brand.css'), 'utf8');
    expect(css).toMatch(/\.dz-brand \{[^}]*--dz-brand-body: var\(--color-text\); --dz-brand-dot: var\(--color-accent\)/);
    expect(css).toMatch(/\.dz-mark-ok \{ --dz-brand-dot: #595d6c; \}/);
    expect(css).toMatch(/\.dz-mark-offline \{ --dz-brand-body: #595d6c; --dz-brand-dot: #3f424d; \}/);
    expect(css).toMatch(/data-theme="light"\] \.dz-brand-theme \.dz-brand-dot[^{]*\{ filter: none; \}/);
  });
});

describe('DozorLogo', () => {
  it('keeps the proportions of the logo and labels itself', () => {
    render(<DozorLogo height={48} label="Dozor" />);
    const svg = screen.getByRole('img', { name: 'Dozor' });
    expect(svg.getAttribute('width')).toBe('177.76');
    expect(svg.getAttribute('viewBox')).toBe('14 8 177.76 48');
    expect(svg.querySelector('.dz-brand-word')).not.toBeNull();
  });
});
