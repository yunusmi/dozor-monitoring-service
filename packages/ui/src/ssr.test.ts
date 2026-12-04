// @vitest-environment node
// Runs in the node environment (no docblock; a .ts file): there is no window, no document, no navigator. This is what Astro's
// server render sees. A component that touches the DOM while rendering throws here.
import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Avatar } from './avatar';
import { Banner } from './banner';
import { Button, ButtonLink, IconButton } from './button';
import { Card, CardText } from './card';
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
import { QrCode } from './qr-code';
import { Radio, RadioGroup } from './radio';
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
import { applyTheme, themeAttributes } from './tokens';
import { Toggle } from './toggle';
import { Tooltip } from './tooltip';
import { UptimeBars } from './uptime-bars';

const noop = (): void => undefined;

describe('server rendering without a DOM', () => {
  it('this test really has no DOM', () => {
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');
    expect(typeof navigator === 'undefined' || navigator.userAgent.includes('jsdom') === false).toBe(true);
  });

  const cases: Array<[string, () => ReturnType<typeof h>]> = [
    ['Avatar', () => h(Avatar, { name: 'Аня К' })],
    ['Banner', () => h(Banner, { title: 't', tone: 'problem', announce: 'assertive' })],
    ['Button loading', () => h(Button, { loading: true }, 'x')],
    ['ButtonLink', () => h(ButtonLink, { href: '/x' }, 'x')],
    ['IconButton', () => h(IconButton, { label: 'l', icon: h('i') })],
    ['Card', () => h(Card, { title: 't', kicker: 'k', meta: 'm' }, h(CardText, null, 'p'))],
    ['Checkbox indeterminate', () => h(Checkbox, { label: 'c', indeterminate: true })],
    ['CodeBlock', () => h(CodeBlock, { code: 'c', label: 'l', copyLabel: 'c', copiedLabel: 'd' })],
    ['CodeInput', () => h(CodeInput, { value: '12', onChange: noop, label: 'l', getDigitLabel: String })],
    ['Dialog open', () => h(Dialog, { open: true, onClose: noop, title: 't' })],
    ['Drawer open', () => h(Drawer, { open: true, onClose: noop, title: 't', closeLabel: 'c' })],
    ['EmptyState', () => h(EmptyState, { icon: h('i'), title: 't' })],
    ['Field + Input', () => h(Field, { label: 'l', hint: 'h', error: 'e', children: (c) => h(Input, c) })],
    ['KpiCard', () => h(KpiCard, { label: 'l', value: 'v' })],
    ['Menu', () => h(Menu, { items: [{ id: 'a', label: 'a' }, { id: 's', type: 'separator' as const }], trigger: 't' })],
    ['PasswordMeter', () => h(PasswordMeter, { score: 2, label: 'l', valueText: 'v' })],
    ['Progress', () => h(Progress, { value: null, label: 'l' })],
    ['Radio', () => h(Radio, { name: 'n', label: 'r' })],
    ['RadioGroup', () => h(RadioGroup, { label: 'l', value: 'a', onChange: noop, options: [{ value: 'a', label: 'A' }] })],
    ['Segmented', () => h(Segmented, { label: 'l', options: [{ value: 'a', label: 'A' }], value: 'a', onChange: noop })],
    ['Select', () => h(Select, null, h('option', null, 'a'))],
    ['Sidebar', () => h(Sidebar, { label: 'l' }, h(SidebarItem, { label: 'x', href: '/' }))],
    ['IconRail', () => h(IconRail, { label: 'l' }, h(IconRailItem, { icon: h('i'), label: 'x', badgeLabel: '1' }))],
    ['TopBar', () => h(TopBar, { title: 't' })],
    ['BottomActions', () => h(BottomActions, { label: 'l', children: h(Button, null, 'a') })],
    ['QrCode', () => h(QrCode, { modules: { size: 1, get: () => 1 }, label: 'l' })],
    ['Sparkline', () => h(Sparkline, { values: [1, Number.NaN, 3], label: 'l' })],
    ['StatusDot', () => h(StatusDot, { status: 'problem', pulse: true, label: 'l' })],
    ['Table', () => h(Table, null, h('tbody', null, h('tr', null, h(Th, null, 'a'), h(Td, null, 'b'))))],
    ['Tabs', () => h(Tabs, { items: [{ id: 'a', label: 'A', panel: 'p' }], value: 'a', onChange: noop, label: 'l' })],
    ['Tag', () => h(Tag, null, 't')],
    ['Textarea', () => h(Textarea)],
    ['Timeline', () => h(Timeline, null, h(TimelineRow, { time: '1', title: 't' }))],
    ['ToastProvider', () => h(ToastProvider, null, h('p', null, 'x'))],
    ['Toggle', () => h(Toggle, { checked: true, label: 't', onChange: noop })],
    ['Tooltip', () => h(Tooltip, { content: 'c', children: h('button', null, 'b') })],
    ['UptimeBars', () => h(UptimeBars, { days: [{ state: 'up' }, { state: 'down' }], label: 'l' })],
  ];

  it.each(cases)('%s renders to a string', (_name, make) => {
    expect(() => renderToString(make())).not.toThrow();
    expect(renderToString(make()).length).toBeGreaterThanOrEqual(0);
  });

  it('modals and the toast region are client-only: nothing of them is in the server HTML', () => {
    expect(renderToString(h(Dialog, { open: true, onClose: noop, title: 't' }))).toBe('');
    expect(renderToString(h(Drawer, { open: true, onClose: noop, title: 't' }))).toBe('');
    expect(renderToString(h(ToastProvider, null, h('p', null, 'x')))).not.toContain('role="status"');
  });

  it('components that must be in the server HTML are there, with their classes', () => {
    const html = renderToString(h('div', null, h(Button, { variant: 'primary' }, 'x'), h(Tag, { variant: 'accent' }, 't'), h(UptimeBars, { days: [{ state: 'down' }], label: 'l' })));
    expect(html).toContain('dz-btn-primary');
    expect(html).toContain('dz-tag-accent');
    expect(html).toContain('dz-bar-down');
  });

  it('applyTheme does nothing, and does not throw, without a document; themeAttributes is pure', () => {
    expect(() => { applyTheme('light'); }).not.toThrow();
    expect(themeAttributes('light')).toEqual({ 'data-theme': 'light' });
    expect(themeAttributes('dark')).toEqual({});
  });
});
