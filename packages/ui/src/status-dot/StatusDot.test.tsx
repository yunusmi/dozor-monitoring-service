// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StatusDot } from './index';

afterEach(cleanup);

describe('StatusDot', () => {
  it.each(['healthy', 'degraded', 'problem', 'unknown'] as const)('%s has a text alternative and its own class', (status) => {
    render(<StatusDot status={status} label={`state ${status}`} />);
    expect(screen.getByRole('img', { name: `state ${status}` }).className).toContain(`dz-dot-${status}`);
  });

  it('pulses only for a problem', () => {
    render(<><StatusDot status="problem" pulse label="p" /><StatusDot status="healthy" pulse label="h" /></>);
    expect(screen.getByRole('img', { name: 'p' }).className).toContain('dz-dot-pulse');
    expect(screen.getByRole('img', { name: 'h' }).className).not.toContain('dz-dot-pulse');
  });

  it('css: problem has the glow, healthy has none, pulse stops under reduced motion', () => {
    const css = readFileSync(join(process.cwd(), 'src/status-dot/status-dot.css'), 'utf8');
    expect(css).toMatch(/\.dz-dot-problem \{[^}]*box-shadow: var\(--glow-dot\)/);
    expect(css).not.toMatch(/\.dz-dot-healthy \{[^}]*box-shadow/);
    expect(css).toMatch(/prefers-reduced-motion: reduce\) \{ \.dz-dot-pulse \{ animation: none/);
  });
});
