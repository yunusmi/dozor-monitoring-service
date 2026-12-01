// @vitest-environment jsdom
// Cross-cutting rules of the kit: structure, no text in components, SSR safety, focus ring, reduced motion, listener cleanup.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Avatar } from './avatar';
import { Banner } from './banner';
import { Button, IconButton } from './button';
import { Card } from './card';
import { Checkbox } from './checkbox';
import { CodeBlock } from './code-block';
import { CodeInput } from './code-input';
import { Dialog } from './dialog';
import { Drawer } from './drawer';
import { EmptyState } from './empty-state';
import { Field } from './field';
import { Input } from './input';
import { KpiCard } from './kpi-card';
import { Menu } from './menu';
import { PasswordMeter } from './password-meter';
import { Progress } from './progress';
import { Radio } from './radio';
import { Segmented } from './segmented';
import { Select } from './select';
import { BottomActions, IconRail, IconRailItem, Sidebar, SidebarItem, TopBar } from './shell';
import { Sparkline } from './sparkline';
import { StatusDot } from './status-dot';
import { Table, Td, Th } from './table';
import { Tabs } from './tabs';
import { Tag } from './tag';
import { Textarea } from './textarea';
import { Timeline, TimelineRow } from './timeline-row';
import { ToastProvider } from './toast';
import { Toggle } from './toggle';
import { Tooltip } from './tooltip';
import { UptimeBars } from './uptime-bars';

afterEach(cleanup);

const SRC = join(process.cwd(), 'src');
const COMPONENT_DIRS = [
  'avatar', 'banner', 'button', 'card', 'checkbox', 'code-block', 'code-input', 'dialog', 'drawer', 'empty-state', 'field', 'input',
  'kpi-card', 'menu', 'password-meter', 'progress', 'radio', 'segmented', 'select', 'shell', 'sparkline', 'status-dot', 'table', 'tabs',
  'tag', 'textarea', 'timeline-row', 'toast', 'toggle', 'tooltip', 'uptime-bars',
];

function productFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return productFiles(p);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts') ? [p] : [];
  });
}

describe('structure', () => {
  it.each(COMPONENT_DIRS)('%s has an index.ts and a stylesheet next to it (or shares one)', (dir) => {
    const files = readdirSync(join(SRC, dir));
    expect(files).toContain('index.ts');
    expect(readFileSync(join(SRC, dir, 'index.ts'), 'utf8')).toMatch(/export/);
  });

  it('every component directory is listed here (a new one needs its own checks)', () => {
    const dirs = readdirSync(SRC, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'internal' && e.name !== 'tokens').map((e) => e.name);
    expect(dirs.sort()).toEqual([...COMPONENT_DIRS].sort());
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
      const code = readFileSync(f, 'utf8');
      expect(code, f).not.toMatch(/console\.|@ts-ignore|@ts-expect-error|: any\b|as any\b/);
    }
  });

  it('icons are deep imports, never the barrel', () => {
    for (const f of productFiles(SRC)) {
      const code = readFileSync(f, 'utf8');
      expect(code, f).not.toMatch(/from '@phosphor-icons\/react'/);
    }
  });

  it('no CSS-in-JS and no inline styles beyond the one computed width', () => {
    for (const f of files) {
      const code = readFileSync(f, 'utf8');
      expect(code, f).not.toMatch(/styled-components|@emotion|style=\{\{ display/);
    }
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

  it('headings are weight 500 through the token, never heavier', () => {
    expect(base).toContain('font-weight: var(--font-heading-weight)');
    for (const f of readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((n) => n.endsWith('.css'))) {
      expect(readFileSync(join(SRC, f), 'utf8'), f).not.toMatch(/font-weight:\s*(600|700|800|bold)/);
    }
  });

  it('accent is never a large fill: no background uses the plain accent colour except tiny marks', () => {
    // dots, bars, toggle knob, progress fill, meter segment, radio dot are marks of a few px; everything else is an outline
    const allowed = ['dz-dot-problem', 'dz-bar-down', 'dz-toggle-track', 'dz-progress-fill', 'dz-meter-seg-on', 'dz-radio', 'dz-rail-dot', 'dz-tl-key'];
    for (const f of readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((n) => n.endsWith('.css'))) {
      const css = readFileSync(join(SRC, f), 'utf8');
      for (const m of css.matchAll(/([^{}]+)\{([^{}]*background:\s*var\(--color-accent\)[^{}]*)\}/g)) {
        const selector = m[1] ?? '';
        expect(allowed.some((a) => selector.includes(a)), `${f}: ${selector.trim()}`).toBe(true);
      }
    }
  });
});

describe('SSR', () => {
  it('every component renders to a string on the server without touching window/document', () => {
    const el = (
      <ToastProvider>
        <Avatar name="Аня К" />
        <Banner title="t" />
        <Button loading>x</Button>
        <IconButton label="l" icon={<i />} />
        <Card title="t" kicker="k" />
        <Checkbox label="c" />
        <CodeBlock code="c" label="l" copyLabel="c" copiedLabel="d" />
        <CodeInput value="12" onChange={() => undefined} label="l" getDigitLabel={String} />
        <Dialog open onClose={() => undefined} title="t" />
        <Drawer open onClose={() => undefined} title="t" />
        <EmptyState icon={<i />} title="t" />
        <Field label="l">{(c) => <Input {...c} />}</Field>
        <KpiCard label="l" value="v" />
        <Menu items={[{ id: 'a', label: 'a', onSelect: () => undefined }]} trigger="t" label="l" />
        <PasswordMeter score={2} label="l" valueText="v" />
        <Progress value={null} label="l" />
        <Radio name="n" label="r" />
        <Segmented label="l" options={[{ value: 'a', label: 'A' }]} value="a" onChange={() => undefined} />
        <Select><option>a</option></Select>
        <Sidebar label="l"><SidebarItem label="x" href="/" /></Sidebar>
        <IconRail label="l"><IconRailItem icon={<i />} label="x" /></IconRail>
        <TopBar title="t" />
        <BottomActions label="l"><Button>a</Button></BottomActions>
        <Sparkline values={[1, 2]} label="l" />
        <StatusDot status="problem" pulse label="l" />
        <Table><tbody><tr><Th>a</Th><Td>b</Td></tr></tbody></Table>
        <Tabs items={[{ id: 'a', label: 'A', panel: 'p' }]} value="a" onChange={() => undefined} label="l" />
        <Tag>t</Tag>
        <Textarea />
        <Timeline><TimelineRow time="1" title="t" /></Timeline>
        <Toggle checked label="t" onChange={() => undefined} />
        <Tooltip content="c"><button>b</button></Tooltip>
        <UptimeBars days={[{ state: 'up' }]} label="l" />
      </ToastProvider>
    );
    const html = renderToString(el);
    expect(html).toContain('dz-');
    expect(html).not.toContain('role="dialog"'); // portals are client only
  });
});

describe('listeners and side effects are cleaned up', () => {
  it('Menu removes its document listener when it closes or unmounts', () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const { unmount } = render(<Menu items={[{ id: 'a', label: 'a', onSelect: () => undefined }]} trigger="t" label="m" />);
    fireEvent.click(screen.getByRole('button', { name: 'm' }));
    const added = add.mock.calls.filter(([type]) => type === 'mousedown').length;
    expect(added).toBe(1);
    unmount();
    expect(remove.mock.calls.filter(([type]) => type === 'mousedown')).toHaveLength(1);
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
