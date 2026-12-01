// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Table, Td, Th } from './index';

afterEach(cleanup);

describe('Table', () => {
  it('is a named table with column headers and numeric cells', () => {
    render(
      <Table caption="Services">
        <thead><tr><Th>Name</Th><Th numeric>p95</Th></tr></thead>
        <tbody><tr><Td>api</Td><Td numeric>88</Td></tr></tbody>
      </Table>,
    );
    expect(screen.getByRole('table', { name: 'Services' })).not.toBeNull();
    expect(screen.getByRole('columnheader', { name: 'p95' }).getAttribute('scope')).toBe('col');
    expect(screen.getByText('88').className).toContain('dz-num');
    expect(screen.getByText('api').className).not.toContain('dz-num');
  });

  it('the row rule fades over 48px at both ends and the cell borders stay transparent (handoff)', () => {
    const css = readFileSync(join(process.cwd(), 'src/table/table.css'), 'utf8');
    expect(css).toContain('transparent, color-mix(in srgb, var(--color-text) 8%, transparent) 48px');
    expect(css).toContain('calc(100% - 48px), transparent');
    expect(css).toMatch(/\.dz-table td \{[^}]*border-bottom: 1px solid transparent/);
    expect(css).toContain('tabular-nums');
  });
});
