// @vitest-environment jsdom
// T-393: X6 reads the real GET /search. The answer is data (environment, service of a check, incident number); the row is labelled
// here, and every hit opens a route that is registered and open to a viewer.
import { SEARCH_QUERY_MAX, SearchQuery } from '@dozor/contracts/search';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { featureLoaders } from '../../app/discover';
import type { RouteAccess } from '../../app/features/contract';
import { validateFeature } from '../../app/features/registry';
import { appMessages } from '../../app/i18n/app-messages';
import { hasRole } from '../../app/session/types';
import { createFakeSearchSource } from './fake';
import { messages } from './messages';
import { renderProbe } from './probe.test-utils';
import { SearchBox } from './SearchBox';
import { INCIDENT_STATUSES, STATUS_MESSAGE, createHttpSearchSource, hitPath, parseSearchResponse, queryText, shownHint, type SearchHit } from './source';

afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

const SVC = '0190a5b0-0000-7000-8000-0000000000a1';
const ENV = '0190a5b0-0000-7000-8000-00000000000a';

const row = (over: Record<string, unknown>): Record<string, unknown> => ({
  type: 'service', id: SVC, title: 'gateway', env_id: ENV, env_name: 'production', service_id: null, service_name: null, number: null, status: null, ...over,
});

describe('reading the answer of GET /search', () => {
  it('labels every kind from its data', () => {
    const hits = parseSearchResponse({
      items: [
        row({}),
        row({ type: 'incident', id: 'i1', title: 'gateway: /push-api/health → 503', number: 147, status: 'triggered' }),
        row({ type: 'check', id: 'c1', title: 'GET /health', service_id: SVC, service_name: 'gateway' }),
        row({ type: 'schedule', id: 'p1', title: 'Основное', env_id: null, env_name: null }),
      ],
      truncated: false,
    });
    expect(hits).toEqual([
      { kind: 'service', id: SVC, title: 'gateway', hint: 'production', serviceId: null, envId: ENV, status: null },
      { kind: 'incident', id: 'i1', title: 'INC-147 gateway: /push-api/health → 503', hint: 'production', serviceId: null, envId: ENV, status: 'triggered' },
      { kind: 'check', id: 'c1', title: 'GET /health', hint: 'gateway · production', serviceId: SVC, envId: ENV, status: null },
      { kind: 'schedule', id: 'p1', title: 'Основное', hint: null, serviceId: null, envId: null, status: null },
    ]);
  });

  it('a broken or missing field is left out, never shown: number, names, ids', () => {
    const [incident, check, service] = parseSearchResponse({
      items: [
        row({ type: 'incident', id: 'i1', title: 'down', number: 0, env_name: 7 }),
        row({ type: 'check', id: 'c1', title: 'GET /', service_id: '', service_name: null, env_name: '  ' }),
        row({ service_id: SVC, service_name: 'other', number: 5 }),
      ],
    });
    expect(incident).toMatchObject({ title: 'down', hint: null });
    expect(check).toMatchObject({ serviceId: null, hint: null });
    // only a check carries its service, only an incident its number
    expect(service).toMatchObject({ title: 'gateway', serviceId: null, hint: 'production' });
    expect(parseSearchResponse({ items: [row({ type: 'incident', id: 'i2', title: 't', number: 1.5 })] })[0]?.title).toBe('t');
  });
});

describe('the text sent as q (the contract takes at most SEARCH_QUERY_MAX)', () => {
  const sent = async (query: string): Promise<unknown> => {
    let q: unknown;
    const api = { request: (r: { query: Record<string, unknown> }) => { q = r.query['q']; return Promise.resolve([]); } };
    await createHttpSearchSource(api as never).search({ query, envId: null, signal: new AbortController().signal });
    return q;
  };
  it('a text up to the limit goes as typed; a longer one is cut to the limit, so it is searched instead of refused', async () => {
    expect(SEARCH_QUERY_MAX).toBe(100);
    expect(await sent('gateway')).toBe('gateway');
    expect(await sent('a'.repeat(100))).toBe('a'.repeat(100));
    expect(await sent('a'.repeat(101))).toBe('a'.repeat(100));
    expect(await sent('b'.repeat(5000))).toBe('b'.repeat(100));
    const q = await sent('a'.repeat(101));
    expect(SearchQuery.safeParse({ q }).success).toBe(true);
  });
  it('never cuts through a surrogate pair (a lone half is refused by the server)', () => {
    const emoji = '\u{1F525}';
    // the pair would sit at units 100-101: dropped whole
    expect(queryText(`${'a'.repeat(99)}${emoji}x`)).toBe('a'.repeat(99));
    // the pair ends exactly at unit 100: kept
    expect(queryText(`${'a'.repeat(98)}${emoji}x`)).toBe(`${'a'.repeat(98)}${emoji}`);
    expect(queryText(emoji.repeat(60))).toBe(emoji.repeat(50));
    for (const text of [`${'a'.repeat(99)}${emoji}x`, emoji.repeat(60), `${'я'.repeat(150)}`]) {
      expect(SearchQuery.safeParse({ q: queryText(text) }).success, text).toBe(true);
    }
  });
});

describe('where a hit leads', () => {
  it('a check opens the page of its service, or every check when its service is unknown; a schedule the on-call page', () => {
    expect(hitPath({ kind: 'check', id: 'c1', title: 'GET /', hint: null, serviceId: 'svc/1' })).toBe('/services/svc%2F1');
    expect(hitPath({ kind: 'check', id: 'c1', title: 'GET /', hint: null, serviceId: null })).toBe('/settings/checks');
    expect(hitPath({ kind: 'check', id: 'c1', title: 'GET /', hint: null })).toBe('/settings/checks');
    expect(hitPath({ kind: 'schedule', id: 'p1', title: 'Основное', hint: null })).toBe('/oncall');
  });

  it('every kind opens exactly one registered route that a viewer, also a limited one, may open', async () => {
    const routes: { path: string; access: RouteAccess }[] = [];
    for (const [file, load] of Object.entries(featureLoaders)) {
      const dir = /\/features\/([^/]+)\/feature\.ts$/.exec(file)?.[1] ?? file;
      const { feature } = validateFeature(dir, await load(), appMessages);
      for (const r of feature?.routes ?? []) routes.push({ path: r.path, access: r.access });
    }
    const id = 'x/ü 1';
    const encoded = encodeURIComponent(id);
    const matches = (pattern: string, to: string): boolean => {
      const want = pattern.split('/');
      const got = to.split('/');
      return want.length === got.length && want.every((seg, i) => (seg.startsWith('$') ? got[i] === encoded : seg === got[i]));
    };
    const hits: SearchHit[] = [
      { kind: 'service', id, title: 't', hint: null },
      { kind: 'incident', id, title: 't', hint: null },
      { kind: 'check', id: 'c', title: 't', hint: null, serviceId: id },
      { kind: 'check', id: 'c', title: 't', hint: null, serviceId: null },
      { kind: 'schedule', id: 'p', title: 't', hint: null },
    ];
    for (const hit of hits) {
      const to = hitPath(hit);
      const found = routes.filter((r) => matches(r.path, to));
      expect(found, `${hit.kind}: ${to}`).toHaveLength(1);
      const access = found[0]?.access;
      const opens = access === undefined || access.kind !== 'role' || (hasRole('viewer', access.minRole) && access.unrestrictedScope !== true);
      expect(opens, `${hit.kind}: ${to} is closed to a viewer`).toBe(true);
    }
  });
});

describe('the status of an incident in the quiet column (X6: «открыт»)', () => {
  it('is read for an incident only; an unknown status is left out', () => {
    const hits = parseSearchResponse({
      items: [
        row({ type: 'incident', id: 'i1', title: 'a', number: 1, status: 'acknowledged' }),
        row({ type: 'incident', id: 'i2', title: 'b', number: 2, status: 'snoozed' }),
        row({ type: 'service', id: 's1', title: 'c', status: 'triggered' }),
      ],
    });
    expect(hits.map((h) => h.status)).toEqual(['acknowledged', null, null]);
  });

  it('every status has its words in both languages; an open incident reads «открыт» as in the mockup', () => {
    for (const status of INCIDENT_STATUSES) {
      const key = STATUS_MESSAGE[status];
      expect(messages.ru[key], status).toMatch(/\S/);
      expect(messages.en[key], status).toMatch(/\S/);
    }
    expect(messages.ru[STATUS_MESSAGE.triggered]).toBe('открыт');
    expect(messages.en[STATUS_MESSAGE.triggered]).toBe('open');
    expect(new Set(INCIDENT_STATUSES.map((s) => messages.ru[STATUS_MESSAGE[s]])).size).toBe(INCIDENT_STATUSES.length);
  });

  it('comes first, before the environment; nothing for other kinds or without a status', () => {
    const label = (s: string): string => `<${s}>`;
    const incident: SearchHit = { kind: 'incident', id: 'i', title: 't', hint: 'production', status: 'triggered' };
    expect(shownHint(incident, label)).toBe('<triggered> · production');
    expect(shownHint({ ...incident, hint: null }, label)).toBe('<triggered>');
    expect(shownHint({ ...incident, status: null }, label)).toBe('production');
    expect(shownHint({ kind: 'incident', id: 'i', title: 't', hint: null }, label)).toBeNull();
    expect(shownHint({ kind: 'service', id: 's', title: 't', hint: 'production', status: 'triggered' }, label)).toBe('production');
  });
});

describe('the row of an incident in the search box', () => {
  const answer = {
    items: [
      row({ type: 'incident', id: 'i1', title: 'gateway: /push-api/health → 503', number: 147, status: 'triggered' }),
      row({ type: 'incident', id: 'i2', title: 'gateway slow', number: 146, status: 'resolved', env_name: null }),
      row({ type: 'service', id: SVC, title: 'gateway' }),
    ],
  };

  async function rows(locale: 'ru' | 'en'): Promise<string[]> {
    const source = createFakeSearchSource(parseSearchResponse(answer));
    await renderProbe(createElement(SearchBox, { source, debounceMs: 0 }), { role: 'viewer', locale });
    const input = await screen.findByRole<HTMLInputElement>('combobox');
    fireEvent.change(input, { target: { value: 'gateway' } });
    const options = await screen.findAllByRole('option');
    return options.map((o) => o.querySelector('.search-item-hint')?.textContent ?? '-');
  }

  it('shows the status first, then the environment, as X6 («открыт»)', async () => {
    expect((await rows('ru')).slice(0, 3)).toEqual(['production', 'открыт · production', 'решён']);
  });

  it('in English too', async () => {
    expect((await rows('en')).slice(0, 3)).toEqual(['production', 'open · production', 'resolved']);
  });
});
