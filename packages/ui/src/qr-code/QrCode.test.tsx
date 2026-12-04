// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { QR_QUIET_ZONE, QrCode, qrPath, type QrModules } from './index';

afterEach(cleanup);

/** A 3x3 matrix with dark modules only where the row is 0 and the column is 2 (not symmetric: a swapped get(x, y) is caught). */
const corner: QrModules = { size: 3, get: (row, col) => (row === 0 && col === 2 ? 1 : 0) };

describe('QrCode', () => {
  it('reads modules.get(row, col): a dark module at row 0, column 2 is drawn at x = 2, y = 0 (after the quiet zone)', () => {
    const q = QR_QUIET_ZONE;
    expect(qrPath(corner)).toBe(`M${String(2 + q)} ${String(0 + q)}h1v1h-1z`);
  });

  it('is black on white with a quiet zone of 4 modules on every side', () => {
    render(<QrCode modules={corner} label="code" />);
    const svg = screen.getByRole('img', { name: 'code' });
    expect(svg.getAttribute('viewBox')).toBe('0 0 11 11');
    const rect = svg.querySelector('rect');
    expect([rect?.getAttribute('width'), rect?.getAttribute('height'), rect?.getAttribute('fill')]).toEqual(['11', '11', '#fff']);
    expect(svg.querySelector('path')?.getAttribute('fill')).toBe('#000');
    expect(svg.getAttribute('style')).toBeNull();
  });

  it('only shapes: nothing active, no text, the size and the class are optional', () => {
    render(<QrCode modules={corner} label="code" size={192} className="x" />);
    const svg = screen.getByRole('img', { name: 'code' });
    expect(svg.querySelector('script, foreignObject, image, text, title')).toBeNull();
    expect(svg.getAttribute('width')).toBe('192');
    expect(svg.getAttribute('class')).toBe('dz-qr x');
  });

  it('a matrix that is not a QR symbol draws an empty white square, never throws', () => {
    for (const size of [0, -1, 1.5, Number.NaN, 178]) {
      expect(qrPath({ size, get: () => 1 })).toBe('');
    }
    render(<QrCode modules={{ size: Number.NaN, get: () => 1 }} label="none" />);
    expect(screen.getByRole('img', { name: 'none' }).querySelector('path')?.getAttribute('d')).toBe('');
  });

  it('stays black on white in forced colours (the stylesheet opts out of repainting)', () => {
    const css = readFileSync(join(process.cwd(), 'src/qr-code/qr-code.css'), 'utf8');
    expect(css).toMatch(/@media \(forced-colors: active\)[\s\S]*\.dz-qr \{ forced-color-adjust: none; \}/);
  });
});
