// @vitest-environment jsdom
// Computed styles of the real components in both themes, read by Chromium (a real CSS and layout engine), plus the gallery screenshots.
// What jsdom cannot see - cascade, :has(), color-mix, layout, stacking contexts - is checked here.
import { cleanup, render } from '@testing-library/react';
import { statSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Button } from './button';
import { Dialog, DialogText } from './dialog';
import { Drawer } from './drawer';
import { Input } from './input';
import { StatusDot } from './status-dot';
import { Gallery } from './testing/Gallery';
import { cleanupRun, pngSize, runPage, screenshot } from './testing/chromium';
import { readTokenSheet, type TokenTable } from './testing/tokenSheet';

// BROWSER TEST: needs the Chromium that Playwright installed (see the README of the package); without it these tests are red.
// A cold browser start on a loaded machine is slow: no assertion in this file is about speed, only the time limits are generous.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

// The token values of tokens.css (the handoff with the AA retune of Q-45, T-376), read from the file as the contrast test reads them.
const SHEET = readTokenSheet();
function hexes(t: TokenTable): Record<string, string> {
  const v = (n: string): string => {
    const value = t[n];
    if (value === undefined) throw new Error(`no token ${n}`);
    return value;
  };
  return {
    bg: v('--color-bg'), surface: v('--color-surface'), text: v('--color-text'), accent: v('--color-accent'), accentText: v('--color-accent-text'),
    n100: v('--color-neutral-100'), n300: v('--color-neutral-300'), n400: v('--color-neutral-400'), n500: v('--color-neutral-500'),
    n600: v('--color-neutral-600'), n700: v('--color-neutral-700'), n800: v('--color-neutral-800'),
    a100: v('--color-accent-100'), a200: v('--color-accent-200'), a600: v('--color-accent-600'), a700: v('--color-accent-700'), a800: v('--color-accent-800'),
  };
}
const HEX: Record<'dark' | 'light', Record<string, string>> = { dark: hexes(SHEET.dark), light: hexes(SHEET.light) };

function rgb(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

/** Runs in the page: computed style of a probe (or a selector inside it). */
const PAGE_HELPERS = `
  function probe(n) { var w = document.querySelector('[data-probe="' + n + '"]'); if (!w) throw new Error('no probe ' + n); return w.style.display === 'contents' ? w.firstElementChild : w; }
  function css(el, props, pseudo) { var c = getComputedStyle(el, pseudo || null); var o = {}; props.forEach(function (p) { o[p] = c.getPropertyValue(p); }); return o; }
  function opacityChain(el) { var o = 1; for (var e = el; e; e = e.parentElement) { o *= parseFloat(getComputedStyle(e).opacity); } return o; }
  function box(el) { var r = el.getBoundingClientRect(); return { w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100 }; }
`;

const PROBE_SCRIPT = `${PAGE_HELPERS}
  var o = {};
  o.body = css(document.body, ['background-color', 'color', 'font-family', 'font-size']);
  o.btnPrimary = css(probe('btn-primary'), ['color', 'border-top-color', 'border-top-width', 'background-color', 'font-weight', 'border-top-left-radius', 'font-size']);
  o.btnSecondary = css(probe('btn-secondary'), ['border-top-color', 'color']);
  o.btnGhost = css(probe('btn-ghost'), ['color', 'padding-left', 'background-color']);
  o.btnIcon = box(probe('btn-icon'));
  o.tagAccent = css(probe('tag-accent'), ['background-color', 'color', 'padding-left', 'font-size', 'flex-shrink']);
  o.tagOutline = css(probe('tag-outline'), ['color', 'border-top-color']);
  o.link = css(probe('link'), ['color']);
  o.cardKicker = css(document.querySelector('.dz-card-kicker'), ['color']);
  o.tagNeutral = css(probe('tag-neutral'), ['background-color', 'color']);
  o.kpi = css(probe('kpi'), ['padding-left', 'row-gap', 'background-color', 'border-top-left-radius']);
  o.kpiLabel = css(probe('kpi').children[0], ['font-size', 'color']);
  o.kpiValue = css(probe('kpi').children[1], ['font-size', 'font-weight']);
  o.kpiProblemValue = css(probe('kpi-problem').children[1], ['color']);
  var card = probe('card');
  o.card = css(card, ['background-color', 'padding-left', 'border-top-left-radius', 'opacity', 'transform', 'z-index', 'isolation']);
  var cardText = card.querySelector('.dz-card-text').getBoundingClientRect();
  var cardButton = card.querySelector('button').getBoundingClientRect();
  var cardTitle = card.querySelector('.dz-card-title').getBoundingClientRect();
  o.cardGaps = { textToButton: Math.round((cardButton.top - cardText.bottom) * 10) / 10, titleToText: Math.round((cardText.top - cardTitle.bottom) * 10) / 10, content: css(card.querySelector('.dz-card-content'), ['display']) };
  o.cardChain = { content: opacityChain(card.querySelector('.dz-card-content')), button: opacityChain(card.querySelector('button')), text: opacityChain(card.querySelector('.dz-card-text')) };
  o.bannerProblem = css(probe('banner-problem'), ['box-shadow', 'padding-top', 'padding-left', 'background-color', 'column-gap']);
  var bars = probe('bars').querySelectorAll('.dz-bar');
  o.bars = { count: bars.length, up: css(bars[0], ['height', 'background-color']), degraded: css(bars[30], ['height', 'background-color']), down: css(bars[44], ['height', 'background-color']), gap: css(probe('bars').firstElementChild, ['column-gap', 'height']) };
  var table = probe('table');
  o.table = { th: css(table.querySelector('th'), ['text-transform', 'font-size', 'padding-left']), trImage: css(table.querySelector('tbody tr'), ['background-image']), td: css(table.querySelector('td'), ['border-bottom-color', 'padding-left']) };
  var field = probe('field');
  o.field = { label: css(field.querySelector('label'), ['font-size', 'color']), input: css(field.querySelector('input'), ['min-height', 'padding-left', 'border-top-left-radius', 'background-color', 'font-size', 'border-top-color']), hint: css(field.querySelector('.dz-field-hint'), ['font-size']) };
  var seg = probe('segmented');
  o.seg = { box: css(seg, ['border-top-left-radius', 'display']), checked: css(seg.querySelectorAll('.dz-seg-opt')[1], ['color', 'box-shadow']), idle: css(seg.querySelectorAll('.dz-seg-opt')[0], ['color', 'box-shadow']) };
  var chk = probe('checkbox');
  o.checkbox = { box: box(chk.querySelector('.dz-check-box')), border: css(chk.querySelector('.dz-check-box'), ['border-top-color']), on: css(chk.querySelector('.dz-check-on'), ['display']), mixed: css(chk.querySelector('.dz-check-mixed'), ['display']) };
  var radio = probe('radio');
  o.radio = css(radio.querySelector('.dz-radio-dot'), ['background-color', 'border-top-color', 'box-shadow']);
  var on = probe('toggle-on').querySelector('.dz-toggle-track');
  var off = probe('toggle-off').querySelector('.dz-toggle-track');
  o.toggleOn = { track: Object.assign(box(on), css(on, ['background-color', 'border-top-left-radius', 'box-shadow'])), knob: css(on, ['left', 'width', 'background-color'], '::after') };
  o.toggleOff = { track: css(off, ['background-color', 'box-shadow']), knob: css(off, ['left', 'background-color'], '::after') };
  var tOn = probe('toggle-on'); var tOff = probe('toggle-off');
  var rOn = tOn.getBoundingClientRect(); var rOff = tOff.getBoundingClientRect();
  o.toggleBefore = css(on, ['content', 'position'], '::before');
  o.toggleRows = { cursor: css(tOn, ['cursor']), overlap: !(rOn.right <= rOff.left || rOff.right <= rOn.left || rOn.bottom <= rOff.top || rOff.bottom <= rOn.top) };
  var cells = probe('code-input').querySelectorAll('.dz-code-cell');
  o.code = { cell: Object.assign(box(cells[0]), css(cells[0], ['font-size', 'border-top-color', 'background-color', 'border-top-left-radius'])), next: css(cells[4], ['border-top-color']), gap: css(probe('code-input'), ['column-gap']) };
  var seg4 = probe('meter').children;
  o.meter = { n: seg4.length, on: css(seg4[2], ['background-color']), off: css(seg4[3], ['background-color']), h: css(seg4[0], ['height']) };
  var prog = probe('progress');
  o.progress = { h: css(prog, ['height']), fill: box(prog.firstElementChild), track: box(prog) };
  var tabs = probe('tabs');
  o.tabs = css(tabs.querySelector('[aria-selected="true"]'), ['border-bottom-color', 'border-bottom-width', 'color']);
  var side = probe('sidebar');
  o.sidebar = Object.assign(box(side), css(side, ['padding-left', 'padding-top', 'background-color']), { active: css(side.querySelector('[aria-current="page"]'), ['background-color', 'color', 'font-size', 'padding-left']) });
  o.rail = Object.assign(box(probe('rail')), { item: box(probe('rail').querySelector('.dz-rail-item')) });
  var tl = probe('timeline');
  var row = tl.querySelector('li');
  o.timeline = { cols: css(row, ['grid-template-columns', 'column-gap', 'min-height']), time: css(row.querySelector('time'), ['font-size', 'color']), dotKey: Object.assign(box(row.querySelector('.dz-tl-dot')), css(row.querySelector('.dz-tl-dot'), ['background-color', 'border-top-color'])), title: css(row.querySelector('.dz-tl-title'), ['font-size']), lastLine: css(tl.querySelector('li:last-child .dz-tl-line'), ['display']), line: css(row.querySelector('.dz-tl-line'), ['width', 'background-color']) };
  var code = probe('code-block');
  o.codeBlock = css(code.querySelector('pre'), ['font-size', 'font-family']);
  var spark = probe('sparkline-bars').querySelectorAll('rect');
  o.spark = { n: spark.length, first: css(spark[0], ['fill', 'height']), hotFirst: css(spark[spark.length - 7], ['fill']), beforeHot: css(spark[spark.length - 8], ['fill']), h0: parseFloat(spark[0].getAttribute('height')) };
  var empty = probe('empty');
  o.empty = css(empty, ['border-top-width', 'border-top-left-radius', 'padding-left']);
  o.emptyTitle = css(empty.querySelector('.dz-empty-title'), ['font-size']);
  var toast = probe('toast');
  o.toast = css(toast, ['background-color', 'padding-left', 'padding-top', 'border-top-left-radius', 'font-size', 'box-shadow', 'column-gap']);
  var av = document.querySelector('.dz-avatar');
  o.avatar = Object.assign(box(av), css(av, ['background-color', 'color', 'font-size', 'border-top-left-radius']));
  var dz = document.querySelector('[role="dialog"]');
  o.dialog = css(dz, ['opacity', 'transform', 'filter', 'will-change', 'isolation', 'z-index', 'border-top-left-radius', 'background-color', 'padding-left']);
  o.dialogChain = { button: opacityChain(dz.querySelector('button')), input: opacityChain(dz.querySelector('input')), text: opacityChain(dz.querySelector('.dz-dialog-text')) };
  var dText = dz.querySelector('.dz-dialog-text').getBoundingClientRect();
  var dInput = dz.querySelector('input').getBoundingClientRect();
  o.dialogGaps = { textToInput: Math.round((dInput.top - dText.bottom) * 10) / 10 };
  o.dialogBackdrop =css(dz.parentElement, ['position', 'background-color']);
  // :focus-visible depends on whether the headless window counts as focused, so the rule itself is read from the parsed stylesheet
  var ring = null;
  Array.prototype.forEach.call(document.styleSheets, function (sh) { Array.prototype.forEach.call(sh.cssRules, function (r) { if (r.selectorText === ':focus-visible') { ring = { outline: r.style.getPropertyValue('outline'), offset: r.style.getPropertyValue('outline-offset') }; } }); });
  o.focusRing = ring;
  var forced = [];
  Array.prototype.forEach.call(document.styleSheets, function (s) { Array.prototype.forEach.call(s.cssRules, function (r) { if (r.conditionText && r.conditionText.indexOf('forced-colors') !== -1) { Array.prototype.forEach.call(r.cssRules, function (x) { forced.push(x.selectorText); }); } }); });
  o.forced = forced;
  return o;
`;

let dialogHtml = '';
let galleryHtml = '';
let drawerHtml = '';

beforeAll(() => {
  render(
    <Dialog open onClose={() => undefined} title="Переименовать" actions={<Button variant="primary">Сохранить</Button>}>
      <DialogText>Имя видно всей команде.</DialogText>
      <Input aria-label="Имя" defaultValue="payments-api" />
    </Dialog>,
  );
  dialogHtml = document.body.innerHTML;
  cleanup();
  render(<Drawer open onClose={() => undefined} title="Меню" side="left" closeLabel="Закрыть">Обзор</Drawer>);
  drawerHtml = document.body.innerHTML;
  cleanup();
  galleryHtml = renderToStaticMarkup(<Gallery />);
});

afterAll(() => {
  cleanup();
  cleanupRun();
});

function get(o: unknown, ...path: string[]): unknown {
  let cur: unknown = o;
  for (const key of path) {
    if (typeof cur !== 'object' || cur === null || !(key in cur)) throw new Error(`no ${path.join('.')}`);
    cur = Reflect.get(cur, key);
  }
  return cur;
}

const results: Partial<Record<'dark' | 'light', unknown>> = {};

describe.each(['dark', 'light'] as const)('computed styles in Chromium: %s theme', (theme) => {
  const c = HEX[theme];
  const dividerAlpha = theme === 'dark' ? '0.16' : '0.14';
  // control borders and labels: solid AA values per theme (T-376)
  const controlAlpha = theme === 'dark' ? '0.4' : '0.55';
  const labelAlpha = theme === 'dark' ? '0.7' : '0.8';

  beforeAll(() => {
    results[theme] = runPage(`probe-${theme}`, { theme, body: galleryHtml + dialogHtml, script: PROBE_SCRIPT, fonts: false });
  }, 120_000);

  const r = (...path: string[]): unknown => get(results[theme], ...path);

  it('body: ground and text colour of the theme, Inter', () => {
    expect(r('body', 'background-color')).toBe(rgb(c['bg'] ?? ''));
    expect(r('body', 'color')).toBe(rgb(c['text'] ?? ''));
    expect(String(r('body', 'font-family'))).toContain('Inter');
  });

  it('button primary is an outline in the accent on a transparent ground, weight 500', () => {
    expect(r('btnPrimary', 'color')).toBe(rgb(c['accentText'] ?? ''));
    expect(r('btnPrimary', 'border-top-color')).toBe(rgb(c['accent'] ?? ''));
    expect(r('btnPrimary', 'border-top-width')).toBe('1px');
    expect(r('btnPrimary', 'background-color')).toBe('rgba(0, 0, 0, 0)');
    expect(r('btnPrimary', 'font-weight')).toBe('500');
    expect(r('btnPrimary', 'border-top-left-radius')).toBe('8px');
    expect(r('btnPrimary', 'font-size')).toBe('14px');
  });

  it('button secondary has the divider border, ghost is accent text with 2.8px side padding', () => {
    expect(String(r('btnSecondary', 'border-top-color'))).toContain(`/ ${dividerAlpha})`);
    expect(r('btnGhost', 'color')).toBe(rgb(c['accentText'] ?? ''));
    expect(r('btnGhost', 'padding-left')).toBe('2.8px');
    expect(r('btnIcon', 'w')).toBe(36);
    expect(r('btnIcon', 'h')).toBe(36);
  });

  it('accent text (AA in light): outline tag, card kicker and links use accent-text, the outline border stays the accent', () => {
    expect(r('tagOutline', 'color')).toBe(rgb(c['accentText'] ?? ''));
    expect(r('tagOutline', 'border-top-color')).toBe(rgb(c['accent'] ?? ''));
    expect(r('cardKicker', 'color')).toBe(rgb(c['accentText'] ?? ''));
    expect(r('link', 'color')).toBe(rgb(c['accentText'] ?? ''));
  });

  it('tags: accent-800 ground with accent-100 text, neutral-800 with neutral-100; they do not shrink', () => {
    expect(r('tagAccent', 'background-color')).toBe(rgb(c['a800'] ?? ''));
    expect(r('tagAccent', 'color')).toBe(rgb(c['a100'] ?? ''));
    expect(r('tagAccent', 'padding-left')).toBe('10px');
    expect(r('tagAccent', 'flex-shrink')).toBe('0');
    expect(r('tagNeutral', 'background-color')).toBe(rgb(c['n800'] ?? ''));
    expect(r('tagNeutral', 'color')).toBe(rgb(c['n100'] ?? ''));
  });

  it('KPI card: the handoff card with gap 6, 12px neutral-400 labels, 26px/500 value, accent-200 for a problem', () => {
    expect(r('kpi', 'padding-left')).toBe('8.4px');
    expect(r('kpi', 'row-gap')).toBe('6px');
    expect(r('kpi', 'background-color')).toBe(rgb(c['surface'] ?? ''));
    expect(r('kpiLabel', 'font-size')).toBe('12px');
    expect(r('kpiLabel', 'color')).toBe(rgb(c['n400'] ?? ''));
    expect(r('kpiValue', 'font-size')).toBe('26px');
    expect(r('kpiValue', 'font-weight')).toBe('500');
    expect(r('kpiProblemValue', 'color')).toBe(rgb(c['a200'] ?? ''));
  });

  it('I1: a card does not dim its content and is not a stacking context; only the card paragraph is softened', () => {
    expect(r('card', 'opacity')).toBe('1');
    expect(r('card', 'transform')).toBe('none');
    expect(r('card', 'z-index')).toBe('auto');
    expect(r('card', 'isolation')).toBe('auto');
    expect(r('card', 'background-color')).toBe(rgb(c['surface'] ?? ''));
    expect(r('card', 'padding-left')).toBe('8.4px');
    expect(r('cardChain', 'content')).toBe(1);
    expect(r('cardChain', 'button')).toBe(1);
    expect(r('cardChain', 'text')).toBeCloseTo(0.8, 5);
  });

  it('N7: the children of a card are laid out as items of the card (gap 5.6 between text and button), as in the mockups', () => {
    expect(r('cardGaps', 'content', 'display')).toBe('contents');
    expect(r('cardGaps', 'textToButton')).toBeCloseTo(5.6, 0);
    expect(r('cardGaps', 'titleToText')).toBeCloseTo(5.6, 0);
  });

  it('N7: the parts of a dialog are 14px apart (the paragraph and the input do not touch)', () => {
    expect(r('dialogGaps', 'textToInput')).toBeCloseTo(14, 0);
  });

  it('I1: a dialog does not dim its content and the panel makes no stacking context of its own', () => {
    expect(r('dialog', 'opacity')).toBe('1');
    expect(r('dialog', 'transform')).toBe('none');
    expect(r('dialog', 'filter')).toBe('none');
    expect(r('dialog', 'will-change')).toBe('auto');
    expect(r('dialog', 'isolation')).toBe('auto');
    expect(r('dialog', 'z-index')).toBe('auto');
    expect(r('dialog', 'border-top-left-radius')).toBe('14px');
    expect(r('dialog', 'background-color')).toBe(rgb(c['surface'] ?? ''));
    expect(r('dialogChain', 'button')).toBe(1);
    expect(r('dialogChain', 'input')).toBe(1);
    expect(r('dialogChain', 'text')).toBeCloseTo(0.85, 5);
    expect(r('dialogBackdrop', 'position')).toBe('fixed');
  });

  it('incident banner: 1px accent outline and the 24px glow, on the page ground (no fill)', () => {
    const shadow = String(r('bannerProblem', 'box-shadow'));
    expect(shadow).toContain(rgb(c['accent'] ?? ''));
    expect(shadow).toContain('24px');
    expect(r('bannerProblem', 'background-color')).toBe('rgba(0, 0, 0, 0)');
    expect(r('bannerProblem', 'padding-top')).toBe('14px');
    expect(r('bannerProblem', 'padding-left')).toBe('16px');
    expect(r('bannerProblem', 'column-gap')).toBe('16.8px');
  });

  it('uptime bars: 2px apart, up neutral-600 full height, degraded accent-700 60% high and down accent 3px taller (cue)', () => {
    expect(r('bars', 'count')).toBe(45);
    expect(r('bars', 'gap', 'column-gap')).toBe('2px');
    expect(r('bars', 'gap', 'height')).toBe('22px');
    expect(r('bars', 'up', 'background-color')).toBe(rgb(c['n600'] ?? ''));
    expect(r('bars', 'up', 'height')).toBe('22px');
    expect(r('bars', 'degraded', 'background-color')).toBe(rgb(c['a700'] ?? ''));
    // T-376: up and degraded are close in lightness, the height tells them apart (60% of 22px; Chromium rounds to 1/64 px)
    expect(parseFloat(String(r('bars', 'degraded', 'height')))).toBeCloseTo(13.2, 1);
    expect(r('bars', 'down', 'background-color')).toBe(rgb(c['accent'] ?? ''));
    expect(r('bars', 'down', 'height')).toBe('25px');
  });

  it('table: uppercase 11px headers, a row-level fading rule, transparent cell borders', () => {
    expect(r('table', 'th', 'text-transform')).toBe('uppercase');
    expect(r('table', 'th', 'font-size')).toBe('11px');
    expect(String(r('table', 'trImage', 'background-image'))).toContain('linear-gradient');
    expect(r('table', 'td', 'border-bottom-color')).toBe('rgba(0, 0, 0, 0)');
    expect(r('table', 'td', 'padding-left')).toBe('5.6px');
  });

  it('field and input: 12px label (70% dark, 80% light), 36px input, 6px 10px padding, radius 8, surface ground, control border', () => {
    expect(r('field', 'label', 'font-size')).toBe('12px');
    expect(String(r('field', 'label', 'color'))).toContain(`/ ${labelAlpha})`);
    expect(r('field', 'input', 'min-height')).toBe('36px');
    expect(r('field', 'input', 'padding-left')).toBe('10px');
    expect(r('field', 'input', 'border-top-left-radius')).toBe('8px');
    expect(r('field', 'input', 'background-color')).toBe(rgb(c['surface'] ?? ''));
    expect(r('field', 'input', 'font-size')).toBe('14px');
    expect(String(r('field', 'input', 'border-top-color'))).toContain(`/ ${controlAlpha})`);
  });

  it('segmented: the checked option is accent text with an inset accent outline, the others are not', () => {
    expect(r('seg', 'box', 'border-top-left-radius')).toBe('8px');
    expect(r('seg', 'checked', 'color')).toBe(rgb(c['accentText'] ?? ''));
    expect(String(r('seg', 'checked', 'box-shadow'))).toContain(rgb(c['accent'] ?? ''));
    expect(r('seg', 'idle', 'box-shadow')).toBe('none');
  });

  it('checkbox and radio: 16px box, a check mark only when checked, accent fill on the radio dot', () => {
    expect(r('checkbox', 'box', 'w')).toBe(16);
    expect(r('checkbox', 'border', 'border-top-color')).toBe(rgb(c['accent'] ?? ''));
    expect(r('checkbox', 'on', 'display')).toBe('block');
    expect(r('checkbox', 'mixed', 'display')).toBe('none');
    expect(r('radio', 'border-top-color')).toBe(rgb(c['accent'] ?? ''));
    expect(r('radio', 'background-color')).toBe(rgb(c['accent'] ?? ''));
  });

  it('toggle (handoff): 34x20, radius 10, on = accent-700 track + accent-100 knob at 16px, off = neutral-700 + neutral-400 knob at 2px', () => {
    expect(r('toggleOn', 'track', 'w')).toBe(34);
    expect(r('toggleOn', 'track', 'h')).toBe(20);
    expect(r('toggleOn', 'track', 'border-top-left-radius')).toBe('10px');
    expect(r('toggleOn', 'track', 'background-color')).toBe(rgb(c['a700'] ?? ''));
    expect(r('toggleOn', 'knob', 'left')).toBe('16px');
    expect(r('toggleOn', 'knob', 'width')).toBe('16px');
    expect(r('toggleOn', 'knob', 'background-color')).toBe(rgb(c['a100'] ?? ''));
    expect(r('toggleOff', 'track', 'background-color')).toBe(rgb(c['n700'] ?? ''));
    // T-376: a 1px neutral-600 ring draws the edge of the off track at 3:1; the on track has none
    expect(String(r('toggleOff', 'track', 'box-shadow'))).toBe(`${rgb(c['n600'] ?? '')} 0px 0px 0px 1px inset`);
    expect(r('toggleOn', 'track', 'box-shadow')).toBe('none');
    expect(r('toggleOff', 'knob', 'left')).toBe('2px');
    expect(r('toggleOff', 'knob', 'background-color')).toBe(rgb(c['n400'] ?? ''));
  });

  it('I11: toggle rows are clickable labels and their hit areas do not overlap', () => {
    expect(r('toggleRows', 'cursor', 'cursor')).toBe('pointer');
    expect(r('toggleRows', 'overlap')).toBe(false);
    // no pseudo-element grows the hit area of the 20px track beyond its row
    expect(['none', 'normal']).toContain(r('toggleBefore', 'content'));
  });

  it('code input (A1): 52x60 cells, 24px, radius 8, gap 10, accent border on the cell being filled', () => {
    expect(r('code', 'cell', 'w')).toBe(52);
    expect(r('code', 'cell', 'h')).toBe(60);
    expect(r('code', 'cell', 'font-size')).toBe('24px');
    expect(r('code', 'cell', 'border-top-left-radius')).toBe('8px');
    expect(r('code', 'cell', 'background-color')).toBe(rgb(c['surface'] ?? ''));
    expect(r('code', 'gap', 'column-gap')).toBe('10px');
    expect(r('code', 'next', 'border-top-color')).toBe(rgb(c['accent'] ?? ''));
    expect(String(r('code', 'cell', 'border-top-color'))).toContain(`/ ${controlAlpha})`);
  });

  it('password meter: four segments, three in accent, one in the divider colour', () => {
    expect(r('meter', 'n')).toBe(4);
    expect(r('meter', 'on', 'background-color')).toBe(rgb(c['accent'] ?? ''));
    expect(String(r('meter', 'off', 'background-color'))).toContain(`/ ${dividerAlpha})`);
  });

  it('progress: 4px track, the fill is 62% of it', () => {
    expect(r('progress', 'h', 'height')).toBe('4px');
    expect(Number(r('progress', 'fill', 'w')) / Number(r('progress', 'track', 'w'))).toBeCloseTo(0.62, 2);
  });

  it('tabs: the selected tab has a 2px accent underline', () => {
    expect(r('tabs', 'border-bottom-width')).toBe('2px');
    expect(r('tabs', 'border-bottom-color')).toBe(rgb(c['accent'] ?? ''));
  });

  it('shell: sidebar 232px with 16/12 padding, active item neutral-800 with text colour, rail 68px with 44px targets', () => {
    expect(r('sidebar', 'w')).toBe(232);
    expect(r('sidebar', 'padding-top')).toBe('16px');
    expect(r('sidebar', 'padding-left')).toBe('12px');
    expect(r('sidebar', 'active', 'background-color')).toBe(rgb(c['n800'] ?? ''));
    expect(r('sidebar', 'active', 'color')).toBe(rgb(c['text'] ?? ''));
    expect(r('sidebar', 'active', 'font-size')).toBe('13px');
    expect(r('rail', 'w')).toBe(68);
    expect(r('rail', 'item', 'w')).toBe(44);
    expect(r('rail', 'item', 'h')).toBe(44);
  });

  it('timeline row (A2): 56px | 20px | event, 12px gap, 52px rows, 10px dot with a ring, a 1px line, none after the last row', () => {
    expect(String(r('timeline', 'cols', 'grid-template-columns')).startsWith('56px 20px ')).toBe(true);
    expect(r('timeline', 'cols', 'column-gap')).toBe('12px');
    expect(r('timeline', 'cols', 'min-height')).toBe('52px');
    expect(r('timeline', 'time', 'font-size')).toBe('12px');
    expect(r('timeline', 'time', 'color')).toBe(rgb(c['n400'] ?? ''));
    expect(r('timeline', 'dotKey', 'w')).toBe(10);
    expect(r('timeline', 'dotKey', 'h')).toBe(10);
    expect(r('timeline', 'dotKey', 'background-color')).toBe(rgb(c['accent'] ?? ''));
    expect(r('timeline', 'title', 'font-size')).toBe('14px');
    expect(r('timeline', 'line', 'width')).toBe('1px');
    expect(r('timeline', 'line', 'background-color')).toBe(rgb(c['n800'] ?? ''));
    expect(r('timeline', 'lastLine', 'display')).toBe('none');
  });

  it('code block: 12px monospace', () => {
    expect(r('codeBlock', 'font-size')).toBe('12px');
    expect(String(r('codeBlock', 'font-family'))).toMatch(/mono|Menlo|Consolas/i);
  });

  it('sparkline bars: start at zero, the last seven are accent, the others neutral-600', () => {
    expect(r('spark', 'n')).toBe(17);
    expect(r('spark', 'hotFirst', 'fill')).toBe(rgb(c['accent'] ?? ''));
    expect(r('spark', 'beforeHot', 'fill')).toBe(rgb(c['n600'] ?? ''));
    expect(r('spark', 'first', 'fill')).toBe(rgb(c['n600'] ?? ''));
    expect(Number(r('spark', 'h0'))).toBeCloseTo((3 / 10) * 36, 1);
  });

  it('empty state: 1px divider border, radius 14, 22.4px padding, 17px title', () => {
    expect(r('empty', 'border-top-width')).toBe('1px');
    expect(r('empty', 'border-top-left-radius')).toBe('14px');
    expect(r('empty', 'padding-left')).toBe('22.4px');
    expect(r('emptyTitle', 'font-size')).toBe('17px');
  });

  it('toast (handoff): neutral-800, padding 10x16, radius 8, 13px, gap 8, shadow-lg', () => {
    expect(r('toast', 'background-color')).toBe(rgb(c['n800'] ?? ''));
    expect(r('toast', 'padding-top')).toBe('10px');
    expect(r('toast', 'padding-left')).toBe('16px');
    expect(r('toast', 'border-top-left-radius')).toBe('8px');
    expect(r('toast', 'font-size')).toBe('13px');
    expect(r('toast', 'column-gap')).toBe('8px');
    expect(String(r('toast', 'box-shadow'))).toContain('40px');
  });

  it('avatar (handoff): 28px circle, accent-800 ground, accent-100 initials at 11px', () => {
    expect(r('avatar', 'w')).toBe(28);
    expect(r('avatar', 'h')).toBe(28);
    expect(r('avatar', 'border-top-left-radius')).toBe('50%');
    expect(r('avatar', 'background-color')).toBe(rgb(c['a800'] ?? ''));
    expect(r('avatar', 'color')).toBe(rgb(c['a100'] ?? ''));
    expect(r('avatar', 'font-size')).toBe('11px');
  });

  it('focus ring: 2px solid accent, offset 2px', () => {
    expect(r('focusRing', 'outline')).toBe('2px solid var(--color-accent)');
    expect(r('focusRing', 'offset')).toBe('2px');
  });

  it('forced-colors: the cues that carry state have their own rules', () => {
    const forced = r('forced');
    const selectors = (Array.isArray(forced) ? forced : []).map(String).join(' | ');
    for (const needle of ['.dz-dot-problem', '.dz-bar-down', '.dz-bar-degraded', '.dz-toggle-track', '.dz-btn-primary', '.dz-seg-opt', '.dz-check-box', '.dz-progress-fill', '.dz-meter-seg-on', ':focus-visible']) {
      expect(selectors, needle).toContain(needle);
    }
  });
});

describe('motion and the status dot in Chromium', () => {
  it('under prefers-reduced-motion the pulse and the toast animation are off and the spinner stops', () => {
    const out = runPage('reduced-motion', {
      body: galleryHtml,
      args: ['--force-prefers-reduced-motion'],
      script: `${PAGE_HELPERS}
        var dot = document.querySelector('.dz-dot-pulse');
        var spinner = document.querySelector('.dz-btn-spinner');
        return { query: matchMedia('(prefers-reduced-motion: reduce)').matches, dot: css(dot, ['animation-name']), toast: css(probe('toast'), ['animation-name']), spinner: css(spinner, ['animation-duration']) };`,
    });
    expect(get(out, 'query')).toBe(true);
    expect(get(out, 'dot', 'animation-name')).toBe('none');
    expect(get(out, 'toast', 'animation-name')).toBe('none');
    expect(parseFloat(String(get(out, 'spinner', 'animation-duration')))).toBeLessThanOrEqual(0.001);
  });

  it('without the preference the pulse, the toast and the spinner animate', () => {
    const out = runPage('motion', {
      body: galleryHtml,
      script: `${PAGE_HELPERS}
        return { dot: css(document.querySelector('.dz-dot-pulse'), ['animation-name']), toast: css(probe('toast'), ['animation-name']), spinner: css(document.querySelector('.dz-btn-spinner'), ['animation-name']) };`,
    });
    expect(get(out, 'dot', 'animation-name')).toBe('dz-pulse');
    expect(get(out, 'toast', 'animation-name')).toBe('dz-in');
    expect(get(out, 'spinner', 'animation-name')).toBe('dz-spin');
  });

  it('the main pair differs by shape: a problem dot has a ring, a healthy dot has none (cue), and cue="none" is the plain mockup', () => {
    // the real component, with its default cue, so dropping the cue from StatusDot turns this red
    const html = renderToStaticMarkup(
      <div>
        <span data-probe="healthy" style={{ display: 'contents' }}><StatusDot status="healthy" label="h" /></span>
        <span data-probe="problem" style={{ display: 'contents' }}><StatusDot status="problem" label="p" /></span>
        <span data-probe="plain" style={{ display: 'contents' }}><StatusDot status="problem" cue="none" label="n" /></span>
        <span data-probe="degraded" style={{ display: 'contents' }}><StatusDot status="degraded" label="d" /></span>
      </div>,
    );
    const out = runPage('dots', {
      body: html,
      script: `${PAGE_HELPERS}
        var props = ['outline-style', 'outline-width', 'background-color', 'box-shadow'];
        return { healthy: css(probe('healthy'), props), problem: css(probe('problem'), props), plain: css(probe('plain'), props), degraded: css(probe('degraded'), props) };`,
    });
    expect(get(out, 'healthy', 'outline-style')).toBe('none');
    expect(get(out, 'problem', 'outline-style')).toBe('solid');
    expect(get(out, 'plain', 'outline-style')).toBe('none');
    expect(get(out, 'degraded', 'background-color')).toBe(rgb('#796cbf')); // solid accent-600, as in the mockup
    expect(String(get(out, 'problem', 'box-shadow'))).toContain('10px'); // the glow stays
  });
});

const shotSizes = new Map<string, number>();

describe('gallery screenshots (looked at by a person; here only proof that they render)', () => {
  it.each(['dark', 'light'] as const)('%s theme: gallery, dialog and drawer render to PNG', (theme) => {
    const shots = [
      screenshot(`gallery-${theme}`, { theme, body: galleryHtml, fonts: true }, { width: 1160, height: 2300 }),
      screenshot(`dialog-${theme}`, { theme, body: galleryHtml + dialogHtml, fonts: true }, { width: 1160, height: 640 }),
      screenshot(`drawer-${theme}`, { theme, body: galleryHtml + drawerHtml, fonts: true }, { width: 1160, height: 640 }),
    ];
    expect(shots.map((f) => pngSize(f))).toEqual([
      { width: 1160, height: 2300 },
      { width: 1160, height: 640 },
      { width: 1160, height: 640 },
    ]);
    for (const file of shots) expect(statSync(file).size, file).toBeGreaterThan(20_000);
    const sizes = new Set(shots.map((f) => statSync(f).size));
    expect(sizes.size).toBe(shots.length); // three different pictures, not one blank page three times
    shotSizes.set(theme, statSync(shots[0] ?? '').size);
  }, 180_000);

  it('the two themes are not the same picture', () => {
    expect(shotSizes.get('dark')).toBeGreaterThan(0);
    expect(shotSizes.get('light')).toBeGreaterThan(0);
    expect(shotSizes.get('dark')).not.toBe(shotSizes.get('light'));
  });
});
