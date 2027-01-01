// @vitest-environment jsdom
// Cross-cutting rules of the kit: structure, no text in components, global CSS rules of the handoff, listener cleanup.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from './dialog';
import { Menu } from './menu';

afterEach(cleanup);

const SRC = join(process.cwd(), 'src');
const COMPONENT_DIRS = [
  'avatar', 'banner', 'brand', 'button', 'card', 'checkbox', 'code-block', 'code-input', 'dialog', 'drawer', 'empty-state', 'error-page', 'field', 'input',
  'kpi-card', 'loader', 'menu', 'password-meter', 'progress', 'qr-code', 'radio', 'segmented', 'select', 'shell', 'sparkline', 'status-dot', 'table', 'tabs',
  'tag', 'textarea', 'timeline-row', 'toast', 'toggle', 'tooltip', 'uptime-bars',
];
const NOT_COMPONENTS = ['internal', 'tokens', 'testing', 'contrast', 'theme'];

function productFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'testing' ? [] : productFiles(p);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts') ? [p] : [];
  });
}

function stylesheets(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((n) => n.endsWith('.css'));
}

describe('structure', () => {
  it.each(COMPONENT_DIRS)('%s has an index.ts that exports something', (dir) => {
    expect(readdirSync(join(SRC, dir))).toContain('index.ts');
    expect(readFileSync(join(SRC, dir, 'index.ts'), 'utf8')).toMatch(/export/);
  });

  it('every component directory is listed here (a new one needs its own checks)', () => {
    const dirs = readdirSync(SRC, { withFileTypes: true }).filter((e) => e.isDirectory() && !NOT_COMPONENTS.includes(e.name)).map((e) => e.name);
    expect(dirs.sort()).toEqual([...COMPONENT_DIRS].sort());
  });

  it('the public entries of the package are the component directories plus tokens, theme and contrast', () => {
    const entries = readdirSync(SRC, { withFileTypes: true }).filter((e) => e.isDirectory() && readdirSync(join(SRC, e.name)).includes('index.ts')).map((e) => e.name);
    expect(entries.sort()).toEqual([...COMPONENT_DIRS, 'tokens', 'theme', 'contrast'].sort());
  });
});

describe('no text and no leftovers in product code', () => {
  const files = productFiles(SRC).filter((f) => f.endsWith('.tsx'));

  it('finds the components', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('JSX has no literal text (all strings are props; i18n lives in the apps)', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const code = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/=>/g, '');
      for (const m of code.matchAll(/>([^<>\n]*)</gu)) {
        const text = (m[1] ?? '').replace(/\{[^{}]*\}/g, '');
        // comparisons such as `length >= 1 && n <= 12` are code, not text
        if (/\p{L}/u.test(text) && !/[=&;()]/.test(text)) offenders.push(`${f}: ${text}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('no console output, no ts-ignore, no any', () => {
    for (const f of productFiles(SRC)) {
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/console\.|@ts-ignore|@ts-expect-error|: any\b|as any\b/);
    }
  });

  it('icons are deep imports, never the barrel', () => {
    for (const f of productFiles(SRC)) {
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/from '@phosphor-icons\/react'/);
    }
  });

  it('no CSS-in-JS and no inline style other than the one computed width of the progress bar', () => {
    for (const f of files) {
      const code = readFileSync(f, 'utf8');
      expect(code, f).not.toMatch(/styled-components|@emotion/);
      const inline = code.match(/style=\{/g) ?? [];
      expect(inline.length, f).toBe(f.endsWith('Progress.tsx') ? 1 : 0);
    }
  });

  it('no module reads window, document or navigator while it is imported (the server has none of them): checked on the syntax tree', () => {
    const offenders: string[] = [];
    for (const f of productFiles(SRC)) {
      const source = ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true, f.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      // everything that runs at import time: top-level statements, except the BODIES of functions and classes' methods
      const visit = (node: ts.Node): void => {
        if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
        if (ts.isIdentifier(node) && ['window', 'document', 'navigator', 'localStorage'].includes(node.text)) {
          const parent = node.parent;
          const isProperty = ts.isPropertyAccessExpression(parent) && parent.name === node;
          const isTypeof = ts.isTypeOfExpression(parent);
          if (!isProperty && !isTypeof) offenders.push(`${f}: ${node.text} at import time`);
        }
        ts.forEachChild(node, visit);
      };
      for (const statement of source.statements) {
        if (ts.isImportDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) continue;
        visit(statement);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the syntax-tree check sees a violation (it is not vacuous)', () => {
    const source = ts.createSourceFile('x.ts', 'export const w = window.innerWidth;', ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isIdentifier(node) && node.text === 'window') found.push('window');
      ts.forEachChild(node, visit);
    };
    for (const s of source.statements) visit(s);
    expect(found).toEqual(['window']);
  });
});

describe('global CSS rules of the handoff', () => {
  const base = readFileSync(join(SRC, 'tokens/base.css'), 'utf8');

  it('focus ring is 2px accent with a 2px offset', () => {
    expect(base).toContain(':focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }');
  });

  it('reduced motion switches animations and transitions off', () => {
    expect(base).toMatch(/prefers-reduced-motion: reduce[\s\S]*animation-duration: 0\.001ms !important[\s\S]*transition-duration: 0\.001ms !important/);
  });

  it('img, figure and figcaption follow the handoff base', () => {
    expect(base).toContain('img { display: block; max-width: 100%; }');
    expect(base).toContain('figure { margin: 0; }');
    expect(base).toMatch(/figcaption \{ font-size: 11px; margin-top: var\(--space-1\)/);
  });

  it('headings are weight 500 through the token, never heavier', () => {
    expect(base).toContain('font-weight: var(--font-heading-weight)');
    for (const f of stylesheets()) {
      expect(readFileSync(join(SRC, f), 'utf8'), f).not.toMatch(/font-weight:\s*(600|700|800|bold)/);
    }
  });

  it('every state-bearing component has a forced-colors rule', () => {
    const needles: Record<string, string> = {
      'status-dot/status-dot.css': '.dz-dot-problem',
      'uptime-bars/uptime-bars.css': '.dz-bar-down',
      'toggle/toggle.css': '.dz-toggle-track',
      'button/button.css': '.dz-btn-primary',
      'segmented/segmented.css': '.dz-seg-opt',
      'checkbox/checkbox.css': '.dz-check-box',
      'progress/progress.css': '.dz-progress-fill',
      'password-meter/password-meter.css': '.dz-meter-seg-on',
      'sparkline/sparkline.css': '.dz-spark-hot',
      'timeline-row/timeline-row.css': '.dz-tl-key',
      'tabs/tabs.css': '[aria-selected="true"]',
    };
    for (const [file, needle] of Object.entries(needles)) {
      const css = readFileSync(join(SRC, file), 'utf8');
      const at = css.indexOf('@media (forced-colors: active)');
      expect(at, file).toBeGreaterThan(-1);
      expect(css.slice(at), file).toContain(needle);
    }
  });

  it('accent is never a large fill: a plain accent background only on marks of a few pixels', () => {
    const allowed = ['dz-dot-problem', 'dz-bar-down', 'dz-progress-fill', 'dzl-bars::before', 'dz-meter-seg-on', 'dz-radio', 'dz-rail-dot', 'dz-tl-key', 'dz-spark'];
    for (const f of stylesheets()) {
      const css = readFileSync(join(SRC, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const m of css.matchAll(/([^{}]+)\{([^{}]*background:\s*var\(--color-accent\)[^{}]*)\}/g)) {
        const selector = m[1] ?? '';
        expect(allowed.some((a) => selector.includes(a)), `${f}: ${selector.trim()}`).toBe(true);
      }
    }
  });
});

describe('listeners and side effects are cleaned up', () => {
  it('Menu removes its capture-phase document listener when it closes or unmounts', () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const { unmount } = render(<Menu items={[{ id: 'a', label: 'a' }]} trigger="t" />);
    fireEvent.click(screen.getByRole('button', { name: 't' }));
    expect(add.mock.calls.filter(([type, , capture]) => type === 'mousedown' && capture === true)).toHaveLength(1);
    unmount();
    expect(remove.mock.calls.filter(([type, , capture]) => type === 'mousedown' && capture === true)).toHaveLength(1);
    add.mockRestore();
    remove.mockRestore();
  });

  it('the modal engine installs its document listeners once for any number of dialogs and removes them with the last', () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const { rerender, unmount } = render(<><Dialog open onClose={() => undefined} title="a" /><Dialog open onClose={() => undefined} title="b" /></>);
    const keydowns = (calls: typeof add.mock.calls): number => calls.filter(([type]) => type === 'keydown').length;
    expect(keydowns(add.mock.calls)).toBe(1);
    rerender(<><Dialog open={false} onClose={() => undefined} title="a" /><Dialog open onClose={() => undefined} title="b" /></>);
    expect(keydowns(remove.mock.calls)).toBe(0);
    unmount();
    expect(keydowns(remove.mock.calls)).toBe(1);
    add.mockRestore();
    remove.mockRestore();
  });

  it('a Dialog unmounted while open restores the body scroll', () => {
    const { unmount } = render(<Dialog open onClose={() => undefined} title="t" />);
    expect(document.body.style.overflow).toBe('hidden');
    unmount();
    expect(document.body.style.overflow).toBe('');
  });
});

it('the opening progress accent is masked into 4px marks', () => {
  const css = readFileSync(join(SRC, 'loader/loader.css'), 'utf8');
  expect(css).toMatch(/\.dzl-bars \{[^}]*mask: repeating-linear-gradient\(90deg, #000 0 4px, transparent 4px 9px\)/);
});
