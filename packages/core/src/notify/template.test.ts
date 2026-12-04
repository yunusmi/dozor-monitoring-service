import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_RENDERED_LENGTH, MAX_VALUE_SOURCE_LENGTH, MIN_RENDER_LIMIT, N5_VARIABLES, TELEGRAM_MAX_LENGTH, VALUE_SOURCE_FACTOR,
  checkEmailAddress, decodePunycode, isBlank, renderTemplate, safeSubject, truncateRenderedHtml, validateTemplate,
} from './index.ts';
import type { RenderOptions, RenderResult, TemplateChannel, TemplateContext, TemplateValue } from './index.ts';

const CHANNELS: readonly TemplateChannel[] = ['telegram', 'email', 'push'];
const ch = (...cps: number[]): string => String.fromCharCode(...cps);
const hex = (s: string): string => [...s].map((c) => (c.codePointAt(0) ?? 0).toString(16)).join(' ');
const opts = (channel: TemplateChannel, o: Partial<RenderOptions> = {}): RenderOptions => ({ channel, timeZone: 'UTC', limit: 4096, maxValueLength: 1000, ...o });
const render = (source: string, ctx: TemplateContext, channel: TemplateChannel, o: Partial<RenderOptions> = {}) => renderTemplate(source, ctx, opts(channel, o));
const codes = (source: unknown, channel: TemplateChannel = 'telegram') => validateTemplate(source as string, { channel }).map((e) => e.code);
const text = (r: RenderResult): string => (r.ok ? r.text : assert.fail(JSON.stringify(r.errors)));
const problems = (r: RenderResult): string[] => (r.ok ? r.problems : assert.fail(JSON.stringify(r.errors))).map((e) => e.code);
const bytes = (s: string): number => Buffer.byteLength(s);

// NUL, C0, CR, escape, DEL, C1, NEL, bidi marks, embeddings, overrides, isolates, lone surrogates
const UNSAFE = [0, 1, 8, 0x0b, 0x0c, 0x0d, 0x1b, 0x1f, 0x7f, 0x80, 0x85, 0x9f, 0x61c, 0x200e, 0x200f, 0x202a, 0x202e, 0x2066, 0x2069, 0xd800, 0xdbff, 0xdc00, 0xdfff];
// zero-width and other characters nobody sees
const INVISIBLE = [0x20, 0x09, 0x0a, 0xa0, 0xad, 0x34f, 0x115f, 0x1160, 0x17b4, 0x180e, 0x2000, 0x200a, 0x200b, 0x200c, 0x200d, 0x2028, 0x2029, 0x2060, 0x2061, 0x206a, 0x2800, 0x3000, 0x3164, 0xfe0f, 0xfeff, 0xffa0, 0xfff9];

describe('templates: strict on save', () => {
  it('literal control, bidi and surrogate characters are rejected wherever they are, tab and LF are allowed', () => {
    for (const cp of UNSAFE) {
      for (const channel of CHANNELS) {
        assert.deepEqual(validateTemplate(`ab${ch(cp)}c`, { channel }), [{ code: 'template.unsafe_character', index: 2 }], `${channel} ${cp}`);
        assert.ok(codes(`{{cause${ch(cp)}}}`, channel).includes('template.unsafe_character'), `${channel} ${cp}`);
        assert.ok(codes(`{{#cause}}x${ch(cp)}{{/cause}}`, channel).includes('template.unsafe_character'), `${channel} ${cp}`);
      }
    }
    for (const channel of CHANNELS) {
      assert.deepEqual(codes('a\tb\nc 😀 é', channel), []);
      assert.deepEqual(validateTemplate(`\t\n${ch(0)}`, { channel })[0], { code: 'template.unsafe_character', index: 2 });
    }
  });
  it('the same characters are rejected as entities, also inside a link address', () => {
    for (const cp of UNSAFE) {
      for (const channel of ['telegram', 'email'] as const) {
        assert.deepEqual(codes(`x&#${cp};`, channel), ['template.html.bad_entity'], String(cp));
        assert.deepEqual(codes(`x&#x${cp.toString(16)};`, channel), ['template.html.bad_entity'], String(cp));
      }
      assert.ok(codes(`<a href="https://x.io/&#${cp};">x</a>`).length > 0);
    }
    for (const e of ['&#32;', '&#9;', '&#10;', '&#160;', '&#8203;', '&#x3000;']) assert.ok(codes(`<a href="https://x.io/a${e}b">x</a>`).length > 0, e);
    for (const e of ['&amp;', '&#38;', '&#x26;', '&quot;', '&lt;', '&#1078;', '&#x1F600;']) assert.deepEqual(codes(`<a href="https://x.io/a${e}b">x</a>`), [], e);
    for (const e of ['&#x10FFFF;', '&#1114111;']) assert.deepEqual(codes(`x${e}`), [], e);
    for (const e of ['&#x110000;', '&#1114112;', '&#9999999;']) assert.deepEqual(codes(`x${e}`), ['template.html.bad_entity'], e);
  });
  it('a template that can only be empty is rejected, also as entities and zero-width characters', () => {
    for (const channel of CHANNELS) {
      for (const s of ['', '  \n', ch(0x200b), ch(0x2800, 0x3164), '{{#cause}} {{/cause}}']) assert.deepEqual(codes(s, channel), ['template.empty'], `${channel} ${hex(s)}`);
      for (const s of ['x', '{{cause}}', '{{#cause}}{{cause}}{{/cause}}', '{{#cause}}x{{/cause}}', '.', '😀']) assert.deepEqual(codes(s, channel), [], `${channel} ${s}`);
    }
    for (const channel of ['telegram', 'email'] as const) {
      for (const s of ['<b> </b>', '&#8203;', '<b>&#32;&#x200B;</b>']) assert.deepEqual(codes(s, channel), ['template.empty'], s);
      for (const s of ['&amp;', '<b>x</b>', '&#46;']) assert.deepEqual(codes(s, channel), [], s);
    }
    assert.deepEqual(codes('&#8203;', 'push'), []); // push has no entities: the text is printed as it is
  });
  it('a source that is not text is an error, not an exception', () => {
    for (const v of [null, undefined, 7, {}, [], true]) {
      assert.deepEqual(codes(v), ['template.not_text']);
      const r = renderTemplate(v as string, {}, opts('push'));
      assert.deepEqual(r, { ok: false, errors: [{ code: 'template.not_text', index: 0 }] });
    }
    assert.deepEqual(codes('x'.repeat(10_000)), []);
    assert.deepEqual(codes(ch(0).repeat(10_001)), ['template.too_long']);
    const long = renderTemplate(ch(0).repeat(10_001), {}, opts('push'));
    assert.ok(!long.ok && long.errors[0]?.code === 'template.too_long');
  });
});

describe('templates: tolerant on delivery', () => {
  it('a stored template with unsafe characters is sent without them', () => {
    for (const cp of UNSAFE) {
      for (const channel of CHANNELS) {
        assert.deepEqual(render(`a${ch(cp)}b {{cau${ch(cp)}se}}`, { cause: 'X' }, channel), { ok: true, text: 'ab X', truncated: false, problems: [{ code: 'template.unsafe_character', index: 1 }] });
      }
    }
    // the removal happens before the check, so nothing is assembled from the pieces
    assert.equal(render(`<scr${ch(0)}ipt>x</scr${ch(0)}ipt>`, {}, 'telegram').ok, false);
  });
  it('a value that is not a time is printed as it is and reported', () => {
    for (const [v, shown] of [['yesterday <b>', 'yesterday &lt;b&gt;'], [9e15, '9000000000000000'], [true, 'true']] as ReadonlyArray<readonly [TemplateValue, string]>) {
      const r = render('t {{incident.started_at | time}}', { 'incident.started_at': v }, 'telegram');
      assert.deepEqual(r, { ok: true, text: `t ${shown}`, truncated: false, problems: [{ code: 'template.render.filter_input', index: 2, name: 'time' }] });
    }
    for (const v of [null, undefined]) assert.deepEqual(problems(render('t {{incident.started_at | time}}', { 'incident.started_at': v }, 'push')), []);
  });
  it('a bad time zone gives UTC, says so in the text and is reported', () => {
    const at = { 'incident.started_at': Date.parse('2026-06-01T23:30Z') };
    for (const timeZone of ['Mars/Base', '', undefined as unknown as string]) {
      const show = (filter: string) => render(`{{incident.started_at | ${filter}}}`, at, 'push', { timeZone });
      assert.deepEqual(show('time'), { ok: true, text: '23:30 UTC', truncated: false, problems: [{ code: 'template.render.bad_time_zone', index: 0 }] });
      assert.equal(text(show('date')), '2026-06-01 UTC');
      assert.equal(text(show('datetime')), '2026-06-01 23:30 UTC');
    }
  });
  it('emptiness is judged by what a reader sees: after decoding entities, without invisible characters', () => {
    for (const cp of INVISIBLE) {
      assert.equal(isBlank(ch(cp)), true, cp.toString(16));
      for (const channel of CHANNELS) {
        const r = render('{{cause}}', { cause: ch(cp).repeat(3) }, channel);
        assert.ok(!r.ok && r.errors.at(-1)?.code === 'template.render.empty', `${channel} ${cp.toString(16)}`);
        assert.equal(render('{{cause}}', { cause: `${ch(cp)}a` }, channel).ok, true);
      }
    }
    assert.equal(isBlank(String.fromCodePoint(0xe0020, 0xe0100)), true);
    for (const s of ['a', '.', '😀', 'é', '0', '-', ' x ']) assert.equal(isBlank(s), false, s);
    for (const s of ['&#8203;{{cause}}', '<b>&#32;</b>{{cause}}', '&#x2800;{{cause}}']) {
      for (const channel of ['telegram', 'email'] as const) assert.equal(render(s, {}, channel).ok, false, s);
    }
    assert.equal(render('&amp;{{cause}}', {}, 'telegram').ok, true);
    assert.equal(render('{{cause}}', { cause: '<>' }, 'telegram').ok, true); // a value is never a tag
    assert.equal(render('{{cause}}', { cause: '<b>' }, 'push').ok, true);
    assert.equal(render('&#8203;{{cause}}', {}, 'push').ok, true);
  });
  it('a cut message is never blank: invisible characters in front do not use up the limit', () => {
    const value = `${ch(0x200b).repeat(5000)}  ALERT ${'x'.repeat(5000)}`;
    for (const channel of CHANNELS) {
      const r = render('{{cause}}', { cause: value }, channel, { limit: 100, maxValueLength: 100_000 });
      assert.ok(text(r).startsWith('ALERT'), channel);
      assert.equal(r.ok && r.truncated, true);
    }
    assert.deepEqual(truncateRenderedHtml('  <b> ab c</b>', 4), { text: '<b>ab …</b>', truncated: true });
  });
});

describe('telegram limit', () => {
  // what Telegram counts: UTF-16 units after removing the tags and decoding the entities
  const count = (html: string): number =>
    html.replace(/<[^>]*>/g, '').replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d))).replace(/&(amp|lt|gt|quot);/g, '&').length;

  it('an entity counts as the UTF-16 units of its character', () => {
    assert.deepEqual(truncateRenderedHtml('&#x1F600;'.repeat(3), 6), { text: '&#x1F600;'.repeat(3), truncated: false });
    assert.deepEqual(truncateRenderedHtml('&#x1F600;'.repeat(3), 5), { text: '&#x1F600;&#x1F600;…', truncated: true });
    assert.deepEqual(truncateRenderedHtml('&#128512;'.repeat(3), 4), { text: '&#128512;…', truncated: true });
    assert.deepEqual(truncateRenderedHtml('&amp;&#38;&#x26;a', 4), { text: '&amp;&#38;&#x26;a', truncated: false });
    assert.deepEqual(truncateRenderedHtml('&amp;&#38;&#x26;a', 3), { text: '&amp;&#38;…', truncated: true });
    // not an entity: every character counts
    assert.deepEqual(truncateRenderedHtml('&nbsp;x', 6), { text: '&nbsp…', truncated: true });
    assert.deepEqual(truncateRenderedHtml('&#x10FFFF;&#1114111;', 4).truncated, false);
    const body = '&#x1F600;'.repeat(1000);
    for (const limit of [4096, 1000, 999]) {
      const out = text(render(`${body}{{cause}}`, { cause: '😀'.repeat(3000) }, 'telegram', { limit, maxValueLength: 5000 }));
      assert.ok(count(out) <= limit && count(out) >= limit - 1, `${count(out)} of ${limit}`);
    }
  });
  it('is never above 4096, a higher setting is cut and reported', () => {
    assert.equal(TELEGRAM_MAX_LENGTH, 4096);
    for (const limit of [4097, 10_000, Number.MAX_SAFE_INTEGER]) {
      const r = render('{{cause}}', { cause: 'x'.repeat(5000) }, 'telegram', { limit, maxValueLength: 9000 });
      assert.equal(text(r).length, 4096);
      assert.deepEqual(problems(r), ['template.render.telegram_limit']);
    }
    const ok = render('{{cause}}', { cause: 'x'.repeat(4096) }, 'telegram', { limit: 4096, maxValueLength: 9000 });
    assert.deepEqual([text(ok).length, ok.ok && ok.truncated, problems(ok)], [4096, false, []]);
  });
  it('the work is linear: counted in characters looked at, not in time', () => {
    const shapes = ['<b>x</b>', '<', '&', '&amp;', '<a ', '&#x1F600;', '<b', 'x', '<<b>', '&&#', '&aaaaaaaaaaaaaaaaaaaa', '<b class='];
    for (const s of shapes) {
      const steps = (n: number): number => {
        const counter = { steps: 0 };
        truncateRenderedHtml(s.repeat(n), s.length * n, counter);
        truncateRenderedHtml(s.repeat(n), 1, counter);
        return counter.steps;
      };
      const length = s.length * 5000;
      assert.ok(steps(5000) >= s.length, s);
      assert.ok(steps(5000) <= 2 * 12 * length, `${s}: ${steps(5000)}`);
      assert.ok(Math.abs(steps(10_000) - 2 * steps(5000)) <= 50, `${s}: ${steps(5000)} -> ${steps(10_000)}`);
    }
  });
});

describe('email limit', () => {
  it('a body over the limit becomes a short one: the text without markup, cut, reported', () => {
    const ctx = { 'service.name': 'a & b', 'check.error': 'я'.repeat(500) };
    const r = render('<h1>CRITICAL</h1><p><a href="https://x.io/">{{service.name}}</a>: {{check.error}}</p>', ctx, 'email', { limit: 200 });
    assert.ok(text(r).startsWith('CRITICAL  a &amp; b: яяя'), text(r));
    assert.ok(text(r).endsWith('я…'));
    assert.ok(!/<[^>]*>/.test(text(r)));
    assert.ok(bytes(text(r)) <= 200 && bytes(text(r)) >= 198, String(bytes(text(r))));
    assert.equal(r.ok && r.truncated, true);
    assert.deepEqual(problems(r), ['template.render.too_large']);
  });
  it('the limit counts the rendered UTF-8 size: exactly at the limit nothing changes', () => {
    const body = (limit: number) => render('<p>{{cause}}</p>', { cause: 'я'.repeat(100) }, 'email', { limit });
    assert.deepEqual(body(207), { ok: true, text: `<p>${'я'.repeat(100)}</p>`, truncated: false, problems: [] });
    // the short body has 200 bytes of text and 3 of the ellipsis
    assert.deepEqual(body(206), { ok: true, text: `${'я'.repeat(100)} …`, truncated: true, problems: [{ code: 'template.render.too_large', index: 0 }] });
    assert.equal(text(body(203)), `${'я'.repeat(100)}…`);
    assert.equal(text(body(202)), `${'я'.repeat(99)}…`);
  });
  it('inline tags leave no space, the others one', () => {
    const body = (s: string) => text(render(`${s}{{cause}}`, { cause: 'x'.repeat(300) }, 'email', { limit: 100 })).slice(0, 12);
    assert.equal(body('a<b>b</b><i>c</i><a href="https://x.io/">d</a><code>e</code>'), 'abcdexxxxxxx');
    assert.equal(body('a<br>b<br/>c<p>d</p><blockquote>e</blockquote>'), 'a b c d  e x');
    assert.equal(body('<p>  </p><ul><li>a</li></ul>'), 'a  xxxxxxxxx');
  });
  it('an entity is never cut and its full size counts', () => {
    for (let limit = MIN_RENDER_LIMIT; limit < 60; limit++) {
      const out = text(render('{{cause}}', { cause: '&"<\'>'.repeat(50) }, 'email', { limit }));
      assert.ok(bytes(out) <= limit, `${limit}: ${out}`);
      assert.match(out, /^(?:&(?:amp|quot|lt|gt|#39);)+…$/);
      const wide = text(render('&#x1F600;&#1114111;&#x10FFFF;{{cause}}', { cause: '😀'.repeat(50) }, 'email', { limit }));
      assert.ok(bytes(wide) <= limit);
      assert.ok(wide.startsWith('&#x1F600;'));
    }
  });
  it('the smallest limit still holds something in every channel', () => {
    for (const channel of CHANNELS) {
      for (const limit of [MIN_RENDER_LIMIT - 1, 3, 1, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 20.5]) {
        const r = render('x', {}, channel, { limit });
        assert.ok(!r.ok && r.errors[0]?.code === 'template.render.bad_limit', `${channel} ${limit}`);
      }
      for (const v of ['&', '"', '😀', 'x', '\n\n"', 'я']) {
        const out = text(render('{{cause}}', { cause: v.repeat(500) }, channel, { limit: MIN_RENDER_LIMIT }));
        assert.ok(!isBlank(out.replace('…', '')), `${channel} ${v}`);
      }
      for (const maxValueLength of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) assert.equal(render('x', {}, channel, { maxValueLength }).ok, false);
    }
  });
});

describe('the total output is bounded', () => {
  const big = Number.MAX_SAFE_INTEGER;
  it('many large variables with the largest limits, every channel', () => {
    for (const channel of CHANNELS) {
      const open = channel === 'push' ? '' : '<b>';
      const close = channel === 'push' ? '' : '</b>';
      for (const value of ['"'.repeat(5000), 'x'.repeat(70_000), '😀'.repeat(60_000), '"'.repeat(1_000_000)]) {
        const source = `${open}${'{{cause}}'.repeat(1000)}${close}END`;
        const r = render(source, { cause: value }, channel, { limit: big, maxValueLength: big });
        const out = text(r);
        assert.ok(out.length <= MAX_RENDERED_LENGTH, `${channel}: ${out.length}`);
        assert.ok(bytes(out) <= MAX_RENDERED_LENGTH, `${channel}: ${bytes(out)}`);
        assert.ok(out.length >= 4096, 'not empty');
        assert.equal(r.ok && r.truncated, true);
        assert.ok(out.endsWith(channel === 'telegram' ? '…</b>' : '…'), out.slice(-20));
        assert.ok(!out.includes('END'));
      }
    }
  });
  it('a literal that does not fit is dropped whole, and the cut is reported', () => {
    const head = 'x'.repeat(MAX_RENDERED_LENGTH / 10 - 1);
    const ten = '{{cause}}'.repeat(10); // 10 units of room are left
    for (const channel of ['email', 'push'] as const) {
      const o = { limit: big, maxValueLength: big };
      const fits = render(`${ten}<b>x</b>yz`, { cause: head }, channel, o);
      assert.deepEqual([text(fits).length, fits.ok && fits.truncated], [MAX_RENDERED_LENGTH, false]);
      const over = render(`${ten}<b>x</b>xyz{{cause}}`, { cause: head }, channel, o);
      assert.deepEqual([text(over), over.ok && over.truncated], [`${head.repeat(10)}…`, true]);
    }
    // a value that does not fit keeps as much as certainly fits
    const value = '"'.repeat(MAX_VALUE_SOURCE_LENGTH);
    const cut = text(render('{{cause}}{{cause}}', { cause: value }, 'email', { limit: big, maxValueLength: big }));
    const room = MAX_RENDERED_LENGTH - value.length * 6;
    assert.equal(cut, `${'&quot;'.repeat(value.length + Math.floor(room / 6) - 1)}……`);
  });
  it('T-108: values that fill the size bound exactly are not cut (> and not >=)', () => {
    const ctx: TemplateContext = Object.fromEntries(N5_VARIABLES.map((v) => [v, 'a'.repeat(MAX_RENDERED_LENGTH / N5_VARIABLES.length)]));
    const source = N5_VARIABLES.map((v) => `{{${v}}}`).join('');
    for (const channel of ['email', 'push'] as const) {
      const r = render(source, ctx, channel, { limit: big, maxValueLength: big });
      assert.deepEqual([text(r).length, r.ok && r.truncated, problems(r)], [MAX_RENDERED_LENGTH, false, []], channel);
    }
    // one unit more does not fit and is reported
    const over = render(`${source}b`, ctx, 'push', { limit: big, maxValueLength: big });
    assert.equal(over.ok && over.truncated, true);
  });
  it('T-108: a value that is cut is reported once per variable instead of silently', () => {
    const r = render('{{cause}} {{cause}} {{env.name}}', { cause: 'x'.repeat(50), 'env.name': 'short' }, 'push', { maxValueLength: 10 });
    assert.deepEqual(r, { ok: true, text: 'xxxxxxxxx… xxxxxxxxx… short', truncated: false, problems: [{ code: 'template.render.value_cut', index: 0, name: 'cause' }] });
    // cut by the read cap
    const read = render('{{cause}}', { cause: 'x'.repeat(MAX_VALUE_SOURCE_LENGTH + 1) }, 'push', { maxValueLength: big, limit: big });
    assert.deepEqual(problems(read), ['template.render.value_cut']);
    // exactly maxValueLength is not a cut
    assert.deepEqual(problems(render('{{cause}}', { cause: 'x'.repeat(10) }, 'push', { maxValueLength: 10 })), []);
    // cut at the size bound
    const room = render('{{cause}}{{cause}}', { cause: '"'.repeat(MAX_VALUE_SOURCE_LENGTH) }, 'email', { limit: big, maxValueLength: big });
    assert.deepEqual(problems(room), ['template.render.value_cut', 'template.render.too_large']);
  });
  it('T-130: leading newlines, tabs and prepended concatenation marks of a value are kept, the invisible ones around them go', () => {
    for (const lead of ['\n', '\n\n', '\t', '\n\t\n']) {
      assert.equal(text(render('{{cause}}', { cause: `${ch(0x200b)}${lead}ALERT` }, 'push')), `${lead}ALERT`, JSON.stringify(lead));
    }
    for (const cp of [0x600, 0x601, 0x605, 0x6dd, 0x70f, 0x890, 0x891, 0x8e2, 0x110bd, 0x110cd]) {
      const mark = String.fromCodePoint(cp);
      assert.equal(text(render('{{cause}}', { cause: `${ch(0x20, 0x200b)}${mark}1` }, 'push')), `${mark}1`, cp.toString(16));
      assert.equal(isBlank(mark), true, cp.toString(16));
    }
    // invisible characters after a kept one go too, up to the first visible character
    assert.equal(text(render('{{cause}}', { cause: `\n${ch(0x200b).repeat(50)}Disk full` }, 'push', { maxValueLength: 20 })), '\nDisk full');
    assert.equal(text(render('{{cause}}', { cause: '\n\n        <html>' }, 'push')), '\n\n<html>');
    // the blank braille pattern is still removed, and is written as an escape in the source
    assert.equal(text(render('{{cause}}', { cause: '\u2800ALERT' }, 'push')), 'ALERT');
  });
  it('T-130: value_cut is not reported when a filter output replaces the raw value', () => {
    // eight values (quotes become &quot;) leave 8 units of the size bound; the next one does not fit
    const fillers = N5_VARIABLES.filter((v) => v !== 'incident.started_at' && v !== 'cause');
    const base: TemplateContext = Object.fromEntries(fillers.map((v) => [v, `${'"'.repeat(10_416)}aaa`]));
    const head = fillers.map((v) => `{{${v}}}`).join('');
    const o = { limit: big, maxValueLength: big };
    const cutOf = (r: RenderResult): string[] => problems(r).filter((c) => c === 'template.render.value_cut');
    const filtered = render(`${head}{{incident.started_at | datetime}}`, { ...base, 'incident.started_at': Date.parse('2026-06-01T23:30Z') }, 'email', o);
    assert.equal(filtered.ok && filtered.truncated, true);
    assert.deepEqual(cutOf(filtered), []);
    // the raw value that does not fit is still reported
    assert.deepEqual(cutOf(render(`${head}{{cause}}`, { ...base, cause: 'x'.repeat(20) }, 'email', o)), ['template.render.value_cut']);
  });
  it('T-130: a filtered value that overflows is truncated and not reported as cut on push and telegram', () => {
    const fillers = N5_VARIABLES.filter((v) => v !== 'incident.started_at' && v !== 'cause');
    const base: TemplateContext = Object.fromEntries(fillers.map((v) => [v, 'a'.repeat(MAX_VALUE_SOURCE_LENGTH)]));
    const head = fillers.map((v) => `{{${v}}}`).join('');
    for (const channel of ['push', 'telegram'] as const) {
      const r = render(`${head}{{env.name}}{{service.name}}{{incident.started_at | datetime}}`, { ...base, 'incident.started_at': Date.parse('2026-06-01T23:30Z') }, channel, { limit: big, maxValueLength: big });
      assert.equal(r.ok && r.truncated, true, channel);
      assert.deepEqual(problems(r).filter((c) => c === 'template.render.value_cut'), [], channel);
    }
  });
  it('T-108: invisible leading characters are removed before the cap, so they do not use up maxValueLength', () => {
    const value = `${ch(0x200b)}${ch(0x20).repeat(8)}ALERT`;
    for (const channel of CHANNELS) assert.deepEqual(render('{{cause}}', { cause: value }, channel, { maxValueLength: 6 }), { ok: true, text: 'ALERT', truncated: false, problems: [] });
  });
  it('T-108: a bad filter input is reported once per variable, however often it is used', () => {
    const r = render('{{cause | time}} {{cause | time}} {{cause | time}}', { cause: 'late' }, 'push');
    assert.deepEqual(r, { ok: true, text: 'late late late', truncated: false, problems: [{ code: 'template.render.filter_input', index: 0, name: 'time' }] });
  });
  it('only the start of an endless value is read, the part follows from maxValueLength', () => {
    for (const [maxValueLength, read] of [[1000, 1000 * VALUE_SOURCE_FACTOR], [3, 3 * VALUE_SOURCE_FACTOR], [big, MAX_VALUE_SOURCE_LENGTH]] as const) {
      const show = (cause: string) => text(render('{{cause}}', { cause }, 'push', { maxValueLength }));
      const pad = ch(0).repeat(read - 2);
      assert.equal(show(`${pad}ab${'c'.repeat(100)}`), 'ab…');
      assert.equal(show(`${pad}ab`), 'ab');
    }
    // a whole value of wide characters still fits
    assert.equal(text(render('{{cause}}', { cause: '😀'.repeat(1000) }, 'push', { maxValueLength: 1000, limit: big })), '😀'.repeat(1000));
  });
  it('B1: a value is prepared once per render, counted in units, however often and wherever it is repeated', () => {
    const values = [ch(1).repeat(200_000), '"'.repeat(200_000), '😀'.repeat(50_000), ''];
    for (const channel of CHANNELS) {
      for (const cause of values) {
        for (const maxValueLength of [1, 2000, big]) {
          const cost = (source: string) => {
            const work = { sanitized: 0, escaped: 0 };
            renderTemplate(source, { cause }, opts(channel, { maxValueLength, limit: 100_000 }), work);
            return work;
          };
          const label = `${channel} ${maxValueLength} ${hex(cause.slice(0, 1))}`;
          const read = Math.min(cause.length, MAX_VALUE_SOURCE_LENGTH, maxValueLength * VALUE_SOURCE_FACTOR);
          const one = cost('x{{cause}}');
          assert.equal(one.sanitized, read, label);
          assert.ok(one.escaped <= read + 1, label);
          for (const source of ['{{cause}}'.repeat(1000), '{{#cause}}{{cause}}{{/cause}}'.repeat(300), '{{cause | time}}'.repeat(500), 'x{{cause}}{{#cause}}{{#cause}}{{cause | date}}{{/cause}}{{/cause}}']) {
            const many = cost(`x${source}`);
            assert.equal(many.sanitized, read, label);
            // one preparation more at most: the cut at the size bound
            assert.ok(many.escaped <= 2 * (read + 1), `${label}: ${many.escaped}`);
          }
        }
      }
    }
  });
  it('B1: the total grows with the number of different variables only', () => {
    const ctx: TemplateContext = Object.fromEntries(N5_VARIABLES.map((v) => [v, ch(1).repeat(1_000_000)]));
    const cost = (repeat: number) => {
      const work = { sanitized: 0, escaped: 0 };
      renderTemplate(`x${N5_VARIABLES.map((v) => `{{${v}}}`).join('').repeat(repeat)}`, ctx, opts('push', { maxValueLength: big }), work);
      return work;
    };
    assert.deepEqual(cost(1), { sanitized: N5_VARIABLES.length * MAX_VALUE_SOURCE_LENGTH, escaped: N5_VARIABLES.length });
    assert.deepEqual(cost(40), cost(1));
  });
  it('B1: prepared values are not mixed up between variables, filters and renders', () => {
    const at = Date.parse('2026-06-01T23:30Z');
    const source = '{{cause}}|{{env.name}}|{{cause}}|{{incident.started_at | date}}|{{incident.started_at}}|{{incident.started_at | time}}|{{incident.started_at | date}}';
    const run = (cause: string, channel: TemplateChannel) => text(render(source, { cause, 'env.name': '<e>', 'incident.started_at': at }, channel));
    assert.equal(run('a&', 'telegram'), `a&amp;|&lt;e&gt;|a&amp;|2026-06-01|${at}|23:30|2026-06-01`);
    assert.equal(run('b&', 'push'), `b&|<e>|b&|2026-06-01|${at}|23:30|2026-06-01`);
  });
});

/** Single code points encoded by hand (RFC 3492 with an empty basic string): null when the code point does not exist. */
const BORDERS: ReadonlyArray<readonly [number | null, string]> = [0x80, 0x7ff, 0xd7ff, 0xd800, 0xdfff, 0xe000, 0xffff, 0x10000, 0x10ffff, 0x110000].map((cp) => {
  let delta = cp - 128;
  let code = '';
  for (let k = 36; ; k += 36) {
    const t = k <= 72 ? 1 : k >= 98 ? 26 : k - 72;
    const digit = delta < t ? delta : t + ((delta - t) % (36 - t));
    code += digit < 26 ? String.fromCharCode(97 + digit) : String(digit - 26);
    if (delta < t) break;
    delta = Math.floor((delta - t) / (36 - t));
  }
  return [cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? null : cp, code] as const;
});

describe('email address and subject', () => {
  const ok = (s: unknown): boolean => checkEmailAddress(s as string).ok;
  it('a punycode label is well formed, in any case of the letters', () => {
    for (const a of ['u@example.xn--p1ai', 'u@example.XN--P1AI', 'u@example.Xn--P1ai', 'u@xn--e1afmkfd.xn--p1ai', 'u@XN--E1AFMKFD.COM', 'u@xn--bcher-kva.example', 'u@xn--fiqs8s.xn--fiqs8s', 'u@xn--mgbaam7a8h.ae', 'u@xn--ls8h.la', 'u@a--b.io']) assert.equal(ok(a), true, a);
    const labels = [
      'xn--', 'XN--', 'xn---', 'xn---a', 'xn--a-', 'xn--abc-', 'xn--99999999', 'xn--zzzzzzzzzzzz', 'xn--9', 'xn--p1a!', 'xn--a-9',
      'xn--p1ai9', `xn--${'a'.repeat(60)}`,
    ];
    for (const l of labels) {
      assert.equal(ok(`u@example.${l}`), false, l);
      assert.equal(ok(`u@${l}.com`), false, l);
    }
    for (const a of ['u@x.c1', 'u@x.a-b', 'u@x.x--p1ai', 'u@x.xn-p1ai', 'u@x.123']) assert.equal(ok(a), false, a);
  });
  it('the decoder agrees with the punycode of the platform', () => {
    // labels made by the URL parser of the platform from random letters of several scripts
    let seed = 42;
    const next = (n: number): number => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) % n;
    const scripts = ['абвгдежзиклмн', 'äöüß', '中文网络公司', 'αβγδε', 'abc0'];
    for (let i = 0; i < 500; i++) {
      let label = scripts[i % 4]?.[0] ?? 'ж';
      for (let k = next(8); k >= 0; k--) {
        const script = scripts[next(scripts.length)] ?? '';
        label += script[next(script.length)] ?? '';
      }
      const host = new URL(`https://${label}.com`).hostname;
      assert.match(host, /^xn--/);
      assert.equal(ok(`u@${host}`), true, `${label} ${host}`);
      const code = host.slice(4, -4);
      const expected = label;
      assert.equal(decodePunycode(code), expected, code);
      assert.equal(decodePunycode(code.toUpperCase())?.toLowerCase(), expected);
    }
  });
  it('the decoder: known values and malformed input', () => {
    for (const [code, expected] of [
      ['p1ai', 'рф'], ['bcher-kva', 'bücher'], ['fiqs8s', '中国'], ['ls8h', '💩'],
      ['ihqwcrb4cv8a8dqg056pqjye', '他们为什么不说中文'], ['3b-ww4c5e180e575a65lsy2b', '3年b組金八先生'], // RFC 3492, 7.1
      ['PorqunopuedensimplementehablarenEspaol-fmd56a', 'PorquénopuedensimplementehablarenEspañol'],
      ['egbpdaj6bu4bxfgehfvwxn', 'ليهمابتكلموشعربي؟'],
    ] as const) assert.equal(decodePunycode(code), expected, code);
    for (const code of ['', '-', '-a', 'a-', 'abc-', 'a b', 'a!', 'ü', '9', 'zz', '99999999', 'a'.repeat(64), '9'.repeat(63), `${'9'.repeat(40)}a`, 'a_b', 'p1ai\n', '\n-p1ai']) {
      assert.equal(decodePunycode(code), null, JSON.stringify(code));
    }
    assert.notEqual(decodePunycode(`${'a'.repeat(61)}-a`), null);
    assert.equal(decodePunycode(`${'a'.repeat(62)}-a`), null);
    // the last code point, one more, and the surrogates around them
    for (const [cp, code] of BORDERS) assert.equal(decodePunycode(code), cp === null ? null : String.fromCodePoint(cp), code);
  });
  it('the lengths: 64 for the local part, 254 for the address', () => {
    assert.equal(ok(`${'a'.repeat(64)}@x.io`), true);
    assert.equal(ok(`${'a'.repeat(65)}@x.io`), false);
    const domain = (n: number): string => `${'b'.repeat(60)}.${'b'.repeat(60)}.${'b'.repeat(60)}.${'b'.repeat(n - 183 - 3)}.io`;
    const address = (n: number): string => `u@${domain(n - 2)}`;
    assert.equal(address(254).length, 254);
    assert.equal(ok(address(220)), true);
    assert.equal(ok(address(245)), true);
    assert.deepEqual(checkEmailAddress(`${'a'.repeat(9)}${address(245)}`), { ok: true, address: `${'a'.repeat(9)}${address(245)}` });
    assert.deepEqual(checkEmailAddress(`${'a'.repeat(10)}${address(245)}`), { ok: false, reason: 'too_long' });
  });
  it('not a string is not an address; a bad subject length falls back to the default', () => {
    for (const v of [null, undefined, 7, {}, [], true]) assert.deepEqual(checkEmailAddress(v as string), { ok: false, reason: 'empty' });
    for (const n of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY, undefined]) assert.equal([...safeSubject('x'.repeat(300), n)].length, 200, String(n));
    assert.equal(safeSubject('x'.repeat(300), 1), '…');
    assert.equal(safeSubject('abcdef', 3), 'ab…');
    assert.equal(safeSubject('abc', 3), 'abc');
    assert.equal(safeSubject('😀😀', 2), '😀😀');
    assert.equal(safeSubject('😀😀', 1), '…');
    assert.equal(ok('user29@x.io'), true);
  });
});
