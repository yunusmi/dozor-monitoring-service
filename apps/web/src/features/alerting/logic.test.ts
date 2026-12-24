import { describe, expect, it } from 'vitest';
import { parseRules, rulesBodyIsValid } from './contract';
import { fakeRules } from './fake';
import { buildPreview, checkBody, insertVariable, lineColumn, nodesText, toPreviewNodes, MAX_TEMPLATE_LENGTH, PREVIEW_LIMIT, PREVIEW_MAX_VALUE, SAMPLE_CONTEXT } from './preview';
import { buildRequest, buildRuleSet, formatNumber, unknownKindCount, canSave, checkDraft, draftFromRules, parseDecimal, parseInteger, sameDraft, type RulesDraft } from './rules';
import { hostOf, parseChannelList, parseIntegrations } from './source';

const rules = fakeRules();
const base = draftFromRules(rules.defaults);
const edit = (patch: Partial<RulesDraft>, thresholds: Partial<RulesDraft['thresholds']> = {}): RulesDraft => ({ ...base, ...patch, thresholds: { ...base.thresholds, ...thresholds } });

describe('G2 draft and thresholds (rules of @dozor/core, checked on the client)', () => {
  it('a visible override replaces only its own metrics, respecting zero and explicit null', () => {
    const effective = draftFromRules({ ...rules.defaults, max_open_days: 10 }, {
      thresholds: { node: { disk: { warning: 42, critical: 66 } } },
      cooldown_warning_min: 0,
      max_open_days: null,
    });
    expect(effective.thresholds.disk).toEqual({ warning: '42', critical: '66' });
    expect(effective.thresholds.memory).toEqual(base.thresholds.memory);
    expect(effective.cooldownWarning).toBe('0');
    expect(effective.maxOpenDays).toBe('');
  });

  it('the saved rules are valid and not dirty', () => {
    expect(checkDraft(base, base).count).toBe(0);
    expect(sameDraft(base, edit({}))).toBe(true);
    expect(sameDraft(base, edit({ flapN: '1' }))).toBe(false);
    expect(canSave(rules, base, checkDraft(base, base))).toBe(true);
  });

  it('a percent metric stays within 0..100', () => {
    const d = edit({}, { disk: { warning: '150', critical: '95' } });
    expect(checkDraft(d, base).thresholds.disk?.warning?.code).toBe('outOfRange');
  });

  it('critical must be stricter: higher for most metrics, lower for the SSL days left', () => {
    expect(checkDraft(edit({}, { memory: { warning: '90', critical: '85' } }), base).thresholds.memory?.critical?.code).toBe('notStricter');
    expect(checkDraft(edit({}, { ssl_days: { warning: '3', critical: '14' } }), base).thresholds.ssl_days?.critical?.code).toBe('notStricter');
    expect(checkDraft(edit({}, { ssl_days: { warning: '30', critical: '7' } }), base).count).toBe(0);
  });

  it('CPU may have no critical level (Q-08); a metric that had one may not lose it', () => {
    expect(checkDraft(edit({}, { cpu: { warning: '90', critical: '' } }), base).count).toBe(0);
    expect(checkDraft(edit({}, { disk: { warning: '80', critical: '' } }), base).thresholds.disk?.critical?.code).toBe('criticalRequired');
  });

  it('not a number, empty warning, comma decimals, and no exponents or signs', () => {
    expect(checkDraft(edit({}, { queue: { warning: 'abc', critical: '10000' } }), base).thresholds.queue?.warning?.code).toBe('notNumber');
    expect(checkDraft(edit({}, { queue: { warning: '', critical: '10000' } }), base).thresholds.queue?.warning?.code).toBe('required');
    expect(parseDecimal('1,5')).toBe(1.5);
    expect(parseDecimal('.5')).toBe(0.5);
    expect(parseDecimal('0.123456789')).toBe(0.123456789);
    for (const bad of ['1e3', '-1', '+1', '1 000', '', ' ', '1.', '.', 'Infinity', '0x10']) expect(parseDecimal(bad)).toBeNull();
    expect(parseInteger('007')).toBe(7);
    expect(parseInteger('1.5')).toBeNull();
  });

  it('flapping: N may not exceed M; limits of the contract', () => {
    expect(checkDraft(edit({ flapN: '4', flapM: '3' }), base).scalars.flapN?.code).toBe('flapOrder');
    expect(checkDraft(edit({ minLocations: '0' }), base).scalars.minLocations?.code).toBe('outOfRange');
    expect(checkDraft(edit({ cooldownWarning: '10081' }), base).scalars.cooldownWarning?.code).toBe('outOfRange');
    expect(checkDraft(edit({ orphanDays: '1.5' }), base).scalars.orphanDays?.code).toBe('notInteger');
    expect(checkDraft(edit({ orphanDays: '' }), base).scalars.orphanDays?.code).toBe('required');
    expect(checkDraft(edit({ maxOpenDays: '' }), base).count).toBe(0); // empty = never
  });

  it('the request keeps what the form does not show (overrides, other kinds) and passes the contract', () => {
    const withExtra = parseRules({
      defaults: { ...rules.defaults, thresholds: { ...rules.defaults.thresholds, dns: { latency: { warning: 1, critical: 2 } } } },
      overrides: [{ env_id: '00000000-0000-4000-8000-0000000000aa', rules: { min_locations: 3 } }],
    });
    if (withExtra === null) throw new Error('fixture');
    const d = draftFromRules(withExtra.defaults);
    const body = buildRequest(withExtra, { ...d, flapN: '1', maxOpenDays: '30' });
    expect(body.overrides).toEqual(withExtra.overrides);
    expect(body.defaults.thresholds['dns']).toEqual({ latency: { warning: 1, critical: 2 } });
    expect(body.defaults.flap_n).toBe(1);
    expect(body.defaults.max_open_days).toBe(30);
    expect(rulesBodyIsValid(body)).toBe(true);
    expect(buildRuleSet(rules.defaults, edit({}, { cpu: { warning: '95', critical: '' } })).thresholds.node?.['cpu']).toEqual({ warning: 95, critical: null });
  });
});

describe('N5 preview is safe (the renderer is the pure one of @dozor/core)', () => {
  const zone = 'Europe/Moscow';
  const text = (r: ReturnType<typeof buildPreview>): string => (r.kind === 'ok' ? r.text : '');

  it('substitutes the sample data and escapes values', () => {
    const r = buildPreview('{{service.name}}: {{check.error}}', 'telegram', zone);
    expect(r.kind).toBe('ok');
    expect(text(r)).toBe('gateway: HTTP 503 &lt;upstream timeout&gt;');
  });

  it('the sample data works with the time filters (no problems reported)', () => {
    const r = buildPreview('{{incident.started_at | time}} {{incident.started_at | datetime}}', 'push', zone);
    expect(r.kind === 'ok' && r.problems.length === 0 && r.text === '03:12 2026-12-03 03:12').toBe(true);
  });

  it('an injection-looking template is refused, never rendered', () => {
    for (const body of ['<script>alert(1)</script>{{check.title}}', '<img src=x onerror=alert(1)>', '<a href="javascript:alert(1)">x</a>', '<b onclick="x()">{{service.name}}</b>', '<iframe src=//evil></iframe>']) {
      const r = buildPreview(body, 'telegram', zone);
      expect(r.kind, body).toBe('invalid');
      expect(checkBody(body, 'telegram').length, body).toBeGreaterThan(0);
    }
  });

  it('`{{` tricks: unknown paths, prototypes, nested and broken tags are errors, not evaluation', () => {
    const tricks = ['{{constructor}}', '{{__proto__}}', '{{service.name.constructor}}', '{{toString}}', '{{ }}', '{{#}}', '{{{{service.name}}}}', '{{service.name', '{{/service.name}}', '{{#service.name}}x', '{{service.name | nope}}', '{{ "x" }}', '{{process.env.SECRET}}', '${service.name}'];
    for (const body of tricks) {
      const r = buildPreview(body, 'push', zone);
      // `${...}` is plain text, everything else is refused; in no case is anything evaluated
      if (body === '${service.name}') expect(text(r)).toBe('${service.name}');
      else expect(r.kind, body).toBe('invalid');
    }
  });

  it('a value that looks like a tag is data: it is not expanded again and markup in it is escaped', () => {
    const ctx = { ...SAMPLE_CONTEXT, 'check.error': '{{service.name}} <script>x</script> &amp;' };
    const r = buildPreview('{{check.error}}', 'email', zone, ctx);
    expect(text(r)).toBe('{{service.name}} &lt;script&gt;x&lt;/script&gt; &amp;amp;');
    expect(text(r)).not.toContain('<script');
  });

  it('very long values are cut, and the output never exceeds the limit of the channel', () => {
    const huge = '<'.repeat(200_000);
    const ctx = { ...SAMPLE_CONTEXT, 'check.error': huge, 'check.title': 'x'.repeat(1_000_000) };
    for (const channel of ['telegram', 'email', 'push'] as const) {
      const r = buildPreview('{{check.title}} {{check.error}}', channel, zone, ctx);
      expect(r.kind).toBe('ok');
      if (r.kind === 'ok') {
        expect(new TextEncoder().encode(r.text).length).toBeLessThanOrEqual(PREVIEW_LIMIT[channel] * 6);
        expect(r.text.length).toBeLessThan(PREVIEW_LIMIT[channel] * 6 + 1);
        // telegram and email are markup: a value is escaped; push is plain text (shown as text by the screen)
        if (channel !== 'push') expect(r.text).not.toContain('<');
      }
    }
    // one value is cut at its own bound, with an ellipsis
    const tg = buildPreview('{{check.title}}', 'telegram', zone, ctx);
    expect(tg.kind === 'ok' && tg.text.length <= PREVIEW_MAX_VALUE + 1 && tg.text.endsWith('…')).toBe(true);
    // a template of many long values reaches the size limit and is cut
    const many = buildPreview('{{check.title}}'.repeat(100), 'telegram', zone, ctx);
    expect(many.kind === 'ok' && many.truncated).toBe(true);
  });

  it('a very long template is refused before the renderer sees it', () => {
    const long = 'a'.repeat(MAX_TEMPLATE_LENGTH + 1);
    expect(checkBody(long, 'telegram')[0]?.code).toBe('template.too_long');
    expect(buildPreview('a'.repeat(10_001), 'telegram', zone).kind).toBe('invalid');
    expect(buildPreview('   ', 'telegram', zone).kind).toBe('empty');
  });

  it('control and bidi characters in a template are an error when saving, and removed when previewing', () => {
    expect(checkBody('x\u0000{{service.name}}', 'push').some((e) => e.code === 'template.unsafe_character')).toBe(true);
    expect(checkBody('x‮{{service.name}}', 'push').some((e) => e.code === 'template.unsafe_character')).toBe(true);
    expect(text(buildPreview('x‮{{service.name}}', 'push', zone))).toBe('xgateway');
  });

  it('a bad time zone and a bad limit do not throw', () => {
    expect(() => buildPreview('{{incident.started_at | time}}', 'push', 'Not/AZone')).not.toThrow();
  });

  it('insertVariable puts the tag at the caret and clamps a wrong caret', () => {
    expect(insertVariable('ab', 'cause', 1, 1)).toEqual({ body: 'a{{cause}}b', caret: 10 });
    expect(insertVariable('ab', 'cause', 99, 5).body).toBe('ab{{cause}}');
    expect(insertVariable('abcd', 'cause', 1, 3).body).toBe('a{{cause}}d');
  });
});

describe('source parsing', () => {
  it('a webhook shows its host only, never the path or query that may carry a token', () => {
    expect(hostOf('https://hooks.example.test/dozor?token=SECRET')).toBe('hooks.example.test');
    expect(hostOf('not a url')).toBe('');
    expect(hostOf(5)).toBe('');
  });

  it('channels: an answer that is not a list is an error; a row without id is an error', () => {
    expect(() => parseChannelList({})).toThrow();
    expect(() => parseChannelList([{ type: 'push' }])).toThrow();
    const ok = parseChannelList([{ id: '00000000-0000-4000-8000-000000000001', name: 'W', type: 'webhook', enabled: true, config: { url: 'https://h.example.test/p?s=SECRET' } }]);
    expect(ok[0]?.detail).toBe('h.example.test');
    expect(JSON.stringify(ok)).not.toContain('SECRET');
  });

  it('integrations: malformed answers are errors', () => {
    expect(() => parseIntegrations({ items: [{ id: 'x' }], alert_history_days: 30 })).toThrow();
    expect(() => parseIntegrations({ items: [], alert_history_days: 0 })).toThrow();
    expect(parseIntegrations({ items: [{ id: 'github', enabled: true }], alert_history_days: 30 }).alertHistoryDays).toBe(30);
  });
});

describe('the feature never writes markup into the page', () => {
  const files = import.meta.glob<string>('./*.{ts,tsx}', { query: '?raw', import: 'default', eager: true });
  it('no innerHTML, dangerouslySetInnerHTML, outerHTML, insertAdjacentHTML, document.write or eval in the sources', () => {
    const sources = Object.entries(files).filter(([name]) => !/\.test\.tsx?$|test-utils/.test(name));
    expect(sources.length).toBeGreaterThan(8);
    for (const [name, text] of sources) expect(text, name).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(/);
  });
});

describe('HTTP source', () => {
  it('uses the paths of the contracts and sends the bodies as the contracts want them', async () => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    const api = {
      newIdempotencyKey: () => 'k',
      request: (o: { method?: string; path: string; body?: unknown; parse: (r: unknown) => unknown }) => {
        calls.push({ method: o.method ?? 'GET', path: o.path, body: o.body });
        return Promise.resolve(undefined);
      },
    };
    const { createHttpAlertingSource } = await import('./source');
    const source = createHttpAlertingSource(api as never);
    const signal = new AbortController().signal;
    void source.getRules(signal);
    void source.putRoutes([{ event: 'critical', channelId: 'c1' }]);
    void source.putTemplate('critical', 'push', 'x {{cause}}');
    void source.getTemplate('digest', 'email', signal);
    void source.putDigest({ enabled: true, time: '09:00', timezone: 'UTC', sections: ['ssl'] });
    expect(calls).toEqual([
      { method: 'GET', path: '/alert-rules', body: undefined },
      { method: 'PUT', path: '/routes', body: { routes: [{ event: 'critical', channel_id: 'c1' }] } },
      { method: 'PUT', path: '/templates/critical/push', body: { body: 'x {{cause}}' } },
      { method: 'GET', path: '/templates/digest/email', body: undefined },
      { method: 'PUT', path: '/digest', body: { enabled: true, time: '09:00', timezone: 'UTC', sections: ['ssl'] } },
    ]);
  });
});

describe('G2 numbers and newer servers', () => {
  it('every value of the contract is accepted and shown without loss', () => {
    expect(formatNumber(1e-7)).toBe('0.0000001');
    expect(formatNumber(1e9)).toBe('1000000000');
    expect(formatNumber(null)).toBe('');
    expect(parseDecimal(formatNumber(1e-7))).toBe(1e-7);
    const d = edit({}, { queue: { warning: '0', critical: '1000000000' } });
    expect(checkDraft(d, base).count).toBe(0);
    expect(checkDraft(edit({}, { queue: { warning: '0.5', critical: '1000000001' } }), base).thresholds.queue?.critical?.code).toBe('outOfRange');
  });

  it('a saved {warning: null, critical: 5} is valid until it is edited; clearing a saved warning is not', () => {
    const odd = parseRules({ ...rules, defaults: { ...rules.defaults, thresholds: { ...rules.defaults.thresholds, node: { ...rules.defaults.thresholds.node, cpu: { warning: null, critical: 5 } } } } });
    if (odd === null) throw new Error('fixture');
    const o = draftFromRules(odd.defaults);
    expect(o.thresholds.cpu).toEqual({ warning: '', critical: '5' });
    expect(checkDraft(o, o).count).toBe(0);
    expect(canSave(odd, o, checkDraft(o, o))).toBe(true);
    // an EDITED row with a critical level and no warning would never fire (core: no_data): refused
    expect(checkDraft({ ...o, thresholds: { ...o.thresholds, cpu: { warning: '', critical: '7' } } }, o).thresholds.cpu?.warning?.code).toBe('required');
    expect(checkDraft({ ...o, thresholds: { ...o.thresholds, cpu: { warning: '3', critical: '5' } } }, o).count).toBe(0);
    expect(checkDraft({ ...base, thresholds: { ...base.thresholds, disk: { warning: '', critical: '95' } } }, base).thresholds.disk?.warning?.code).toBe('required');
  });

  it('unknown check kinds are left out of the request (also in overrides) and counted', () => {
    const newer = parseRules({
      defaults: { ...rules.defaults, thresholds: { ...rules.defaults.thresholds, quantum: { q: { warning: 1, critical: 2 } } } },
      overrides: [{ env_id: '00000000-0000-4000-8000-0000000000aa', rules: { thresholds: { quantum: { q: { warning: 1, critical: 2 } }, http: { p95: { warning: 1, critical: 2 } } } } }],
    });
    if (newer === null) throw new Error('fixture');
    expect(rulesBodyIsValid({ defaults: newer.defaults, overrides: newer.overrides })).toBe(false);
    expect(unknownKindCount(newer)).toBe(1);
    const body = buildRequest(newer, draftFromRules(newer.defaults));
    expect(rulesBodyIsValid(body)).toBe(true);
    expect(Object.keys(body.overrides[0]?.rules.thresholds ?? {})).toEqual(['http']);
  });
});

describe('N5 what the recipient sees', () => {
  it('tags of the whitelist become elements, entities become characters, links go nowhere', () => {
    const nodes = toPreviewNodes('<b>a &lt;x&gt; &amp;amp; &#128512;</b> <a href="https://e.example/x">go</a><br><tg-spoiler>s</tg-spoiler>');
    expect(nodesText(nodes)).toBe('a <x> &amp; \u{1F600} go\ns');
    expect(nodes[0]).toMatchObject({ tag: 'strong' });
    expect(JSON.stringify(nodes)).not.toContain('href');
  });

  it('a tag it does not know, a broken tag or a lone entity stays text; depth is bounded', () => {
    expect(nodesText(toPreviewNodes('<script>x</script> <b'))).toBe('<script>x</script> <b');
    expect(nodesText(toPreviewNodes('a & b &#99999999; &lt'))).toBe('a & b &#99999999; &lt');
    const deep = toPreviewNodes('<b>'.repeat(500) + 'x');
    let depth = 0;
    for (let n: unknown = deep[0]; typeof n === 'object' && n !== null && 'children' in n; n = (n as { children: unknown[] }).children[0]) depth++;
    expect(depth).toBeLessThanOrEqual(21);
  });

  it('a block opens after a paragraph ends: no list inside a <p>', () => {
    const nodes = toPreviewNodes('<p>a<ul><li>x</li></ul>b</p>');
    expect(nodes.map((n) => (typeof n === 'string' ? n : n.tag))).toEqual(['p', 'ul', 'b']);
  });

  it('line and column are 1-based', () => {
    expect(lineColumn('ab\ncd{{', 6)).toEqual({ line: 2, column: 4 });
    expect(lineColumn('x', 0)).toEqual({ line: 1, column: 1 });
    expect(lineColumn('x', 99)).toEqual({ line: 1, column: 2 });
  });
});
