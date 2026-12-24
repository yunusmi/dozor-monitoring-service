import { ErrorResponse, NONE, USER, defineEndpoint } from '@dozor/contracts/common';
import { ServiceDep, endpoints, servicesSetEnv } from '@dozor/contracts/services';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { mount, type Who } from '../agents/harness.test-utils';
import { contractServer, type ContractServer, type WireCall, type WireReply } from '../services/wire.test-utils';
import { createFakeGraphSource, ID, sampleGraph } from './fake';
import { GraphView } from './GraphPage';
import { MAX_DRAWN_NODES, layoutGraph, neighbour } from './layout';
import { canEditDependencies } from './rules';
import { createHttpGraphSource, parseGraph } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

const ENV = { id: '11111111-1111-4111-8111-111111111111', key: 'production', name: 'production' };
const ENG: Who = { role: 'engineer', environments: [ENV] };
const click = (el: HTMLElement) => { fireEvent.click(el); };
async function page(source = createFakeGraphSource(), who: Who = ENG) {
  await mount(<GraphView source={source} />, who);
  await screen.findByRole('heading', { level: 1, name: 'Граф зависимостей' });
  await screen.findByRole('group', { name: /Карта зависимостей/ });
  return source;
}
const node = (name: RegExp) => screen.getByRole('button', { name });

describe('layout', () => {
  const g = sampleGraph();
  const layout = layoutGraph(g.nodes.map((n) => ({ id: n.id, name: n.name })), g.edges);
  it('puts what nothing depends on on top and dependencies below', () => {
    expect(layout.placed.get(ID.web)?.row).toBe(0);
    expect((layout.placed.get(ID.pg)?.row ?? 0)).toBeGreaterThan(layout.placed.get(ID.auth)?.row ?? 99);
    expect(layout.drawable).toBe(true);
  });
  it('a cycle is still drawn, in the top row', () => {
    const l = layoutGraph([{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }], [{ from: 'a', to: 'b', source: 'manual', confirmed: true }, { from: 'b', to: 'a', source: 'manual', confirmed: true }]);
    expect(l.cyclic).toEqual(['a', 'b']);
    expect(l.placed.size).toBe(2);
  });
  it('is bounded: a huge graph is not drawn', () => {
    const many = Array.from({ length: MAX_DRAWN_NODES + 1 }, (_, i) => ({ id: `n${i}`, name: `n${i}` }));
    expect(layoutGraph(many, []).drawable).toBe(false);
  });
  it('does not depend on the order of the input', () => {
    const forward = [...layout.placed.values()].map((p) => [p.id, p.row, p.col]).sort();
    const shuffled = layoutGraph([...g.nodes].reverse().map((n) => ({ id: n.id, name: n.name })), [...g.edges].reverse());
    expect([...shuffled.placed.values()].map((p) => [p.id, p.row, p.col]).sort()).toEqual(forward);
    expect(shuffled.rows).toEqual(layout.rows);
  });
  it('arrow keys move along a row and between rows', () => {
    const id = layout.rows[0]?.[0] as string;
    expect(neighbour(layout, id, 'ArrowLeft')).toBeNull();
    expect(neighbour(layout, id, 'ArrowDown')).not.toBeNull();
    expect(neighbour(layout, id, 'ArrowUp')).toBeNull();
    expect(neighbour(layout, id, 'End')).toBe(layout.rows[0]?.at(-1));
  });
});

describe('source and rules', () => {
  it('keeps hidden dependents and dependencies without details or confirmation actions', async () => {
    const data = parseGraph({
      nodes: [{ id: ID.web, name: 'visible', type: 'http', state: 'ok' }],
      edges: [],
      hidden_edges: [
        { service_id: ID.web, hidden_from: true, source: 'manual', confirmed: true },
        { service_id: ID.web, hidden_from: false, source: 'traffic', confirmed: false },
      ],
    });
    await page(createFakeGraphSource({ data }));
    const map = within(screen.getByRole('group', { name: /Карта зависимостей/ }));
    expect(map.getAllByRole('button', { name: 'Скрытый сервис' })).toHaveLength(2);
    click(map.getByRole('button', { name: /visible/ }));
    expect(within(screen.getByRole('complementary')).getAllByText('Скрытый сервис')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /Подтвердить/ })).toBeNull();
    expect(document.body.textContent).not.toContain('hidden-');
  });
  it('reads the contract graph; an unknown source is treated as unconfirmed traffic', () => {
    const data = parseGraph({ nodes: [{ id: ID.web, name: 'a', type: 'http', state: 'sleepy' }], edges: [{ from: ID.web, to: ID.gw, source: 'sonar', confirmed: true }] });
    expect(data.nodes[0]?.state).toBe('sleepy');
    expect(data.edges[0]?.source).toBe('traffic');
  });
  it('confirming needs an engineer who covers the environment', () => {
    expect(canEditDependencies({ role: 'engineer', unrestrictedScope: true, environmentIds: [], companyEnvironmentIds: ['e1', 'e2'] }, 'e1')).toBe(true);
    expect(canEditDependencies({ role: 'engineer', unrestrictedScope: false, environmentIds: ['e1'], companyEnvironmentIds: ['e1', 'e2'] }, 'e1')).toBe(true);
    expect(canEditDependencies({ role: 'engineer', unrestrictedScope: false, environmentIds: ['e2'], companyEnvironmentIds: ['e1', 'e2'] }, 'e1')).toBe(false);
    expect(canEditDependencies({ role: 'viewer', unrestrictedScope: true, environmentIds: [], companyEnvironmentIds: ['e1', 'e2'] }, 'e1')).toBe(false);
    expect(canEditDependencies({ role: 'engineer', unrestrictedScope: true, environmentIds: [], companyEnvironmentIds: ['e1', 'e2'] }, '')).toBe(false);
  });
});

describe('the HTTP source against the API as served (T-167)', () => {
  // services.updateDep is served from the API's local descriptor (apps/api/src/modules/services/descriptors.ts); mirrored here
  const updateDep = defineEndpoint({ ...NONE, id: 'services.updateDep', method: 'PATCH', path: '/api/v1/services/{id}/deps/{to}', auth: USER, params: servicesSetEnv.params.pick({ id: true }).extend({ to: servicesSetEnv.params.shape.env }), body: ServiceDep.pick({ confirmed: true }).strict(), response: ServiceDep, summary: 'mirror' });
  let server: ContractServer | null = null;
  const open = (answer: (call: WireCall) => WireReply) => {
    server = contractServer([...endpoints, updateDep], ErrorResponse, answer);
    return { source: createHttpGraphSource(server.api), calls: server.calls };
  };
  afterEach(() => {
    expect(server?.problems ?? []).toEqual([]);
    server = null;
  });

  it('reads the graph of the environment; the API sends no node state, which reads as unknown', async () => {
    const { source, calls } = open(() => ({ body: { nodes: [{ id: ID.ext, name: 'external', type: 'http' }, { id: ID.pg, name: 'postgresql', type: 'postgres' }], edges: [{ from: ID.ext, to: ID.pg, source: 'traffic', confirmed: false }] } }));
    const data = await source.load(ENV.id, new AbortController().signal);
    expect(data.nodes.map((n) => n.state)).toEqual([undefined, undefined]);
    expect(data.edges).toEqual([{ from: ID.ext, to: ID.pg, source: 'traffic', confirmed: false }]);
    expect(calls.map((c) => [c.endpoint, c.query])).toEqual([['services.graph', { env: ENV.id }]]);
  });

  it('confirms ONE edge with PATCH /services/{from}/deps/{to}, never by sending the whole list back', async () => {
    const { source, calls } = open(() => ({ body: { depends_on_id: ID.pg, source: 'traffic', confirmed: true } }));
    await source.confirmEdge(ID.ext, ID.pg);
    expect(calls.map((c) => [c.endpoint, c.method, c.params, c.body])).toEqual([['services.updateDep', 'PATCH', { id: ID.ext, to: ID.pg }, { confirmed: true }]]);
  });

  it('a gone edge, a cycle, or an answer that is not the confirmed edge is never "confirmed"', async () => {
    const replies: WireReply[] = [
      { status: 404, error: { code: 'not_found', message: 'no such dependency' } },
      { status: 409, error: { code: 'dependency_cycle', message: 'cycle', field: 'params.to' } },
      { body: { depends_on_id: ID.pg, source: 'traffic', confirmed: false } },
    ];
    const { source } = open(() => replies.shift() ?? { status: 500, error: { code: 'internal', message: 'x' } });
    await expect(source.confirmEdge(ID.ext, ID.pg)).rejects.toMatchObject({ code: 'not_found' });
    await expect(source.confirmEdge(ID.ext, ID.pg)).rejects.toMatchObject({ code: 'dependency_cycle' });
    // the change may have happened: the screen says so (mayHaveBeenApplied), never "done"
    await expect(source.confirmEdge(ID.ext, ID.pg)).rejects.toMatchObject({ code: 'invalid_response', mayHaveBeenApplied: true });
  });
});

describe('K2 graph', () => {
  it('has a list alternative with every link and its state', async () => {
    await page();
    const edges = screen.getByRole('table', { name: 'Связи между сервисами окружения' });
    expect(within(edges).getAllByRole('row')).toHaveLength(1 + sampleGraph().edges.length);
    expect(within(screen.getByRole('table', { name: 'Сервисы' })).getAllByRole('row')).toHaveLength(1 + 12);
    expect(within(edges).getAllByText('не подтверждена').length).toBe(3);
  });

  it('unconfirmed traffic edges are dashed and the counters say so', async () => {
    await page();
    const map = screen.getByRole('group', { name: /Карта зависимостей/ });
    expect(map.querySelectorAll('path.graph-edge-traffic')).toHaveLength(3);
    expect(map.querySelectorAll('path.graph-edge-solid')).toHaveLength(10);
    expect(screen.getByText(/12 сервисов · 13 связей · 3 не подтверждены/)).toBeTruthy();
  });

  it('keyboard: arrows move between services, Enter selects, the panel shows what a failure touches and the failure path', async () => {
    await page();
    const web = node(/^checkout-web, /);
    web.focus();
    fireEvent.keyDown(web, { key: 'ArrowDown' });
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^gateway, /);
    expect(node(/^gateway, /).getAttribute('tabindex')).toBe('0');
    expect(web.getAttribute('tabindex')).toBe('-1');
    const pg = node(/^postgresql, /);
    pg.focus();
    fireEvent.keyDown(pg, { key: 'Enter' });
    expect(pg.getAttribute('aria-pressed')).toBe('true');
    const panel = screen.getByRole('complementary', { name: 'Выбрано' });
    expect(within(panel).getByText(/Если упадёт, затронет 3 сервиса/)).toBeTruthy();
    expect(within(panel).getByText('Корневая причина', { exact: false })).toBeTruthy();
    // external reaches postgresql only through an unconfirmed edge: marked and listed apart
    expect(within(panel).getByText('Могут зависеть, если подтвердить связи')).toBeTruthy();
    expect(screen.getByRole('group', { name: /Карта зависимостей/ }).querySelectorAll('path.graph-edge-failure').length).toBe(0);
    // select a failing service: its path to the root is the accent line
    click(screen.getByRole('button', { name: 'Выбрать gateway' }));
    expect(within(screen.getByRole('complementary', { name: 'Выбрано' })).getByText(/Причина сбоя: gateway → external/)).toBeTruthy();
    expect(screen.getByRole('group', { name: /Карта зависимостей/ }).querySelectorAll('path.graph-edge-failure')).toHaveLength(1);
  });

  it('an engineer confirms an unconfirmed edge and the graph refreshes', async () => {
    const source = await page();
    click(screen.getByRole('button', { name: 'Подтвердить связь: external зависит от postgresql' }));
    await waitFor(() => { expect(source.calls).toContain('confirmEdge'); });
    expect(await screen.findByText('Связь подтверждена: external зависит от postgresql')).toBeTruthy();
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Подтвердить связь: external зависит от postgresql' })).toBeNull(); });
  });

  it('refuses to confirm an edge that would close a cycle, and says which', async () => {
    const base = sampleGraph();
    const data = { ...base, edges: [...base.edges, { from: ID.pg, to: ID.web, source: 'traffic' as const, confirmed: false }] };
    await page(createFakeGraphSource({ data }));
    expect(screen.queryByRole('button', { name: 'Подтвердить связь: postgresql зависит от checkout-web' })).toBeNull();
    expect(screen.getAllByText(/Замкнёт цикл: postgresql → checkout-web → gateway → auth → postgresql/).length).toBeGreaterThan(0);
  });

  it('a viewer cannot confirm', async () => {
    await page(createFakeGraphSource(), { role: 'viewer', environments: [ENV] });
    expect(screen.queryByRole('button', { name: /Подтвердить связь/ })).toBeNull();
    expect(screen.getAllByText('не подтверждена').length).toBeGreaterThan(0);
  });

  it('too big to draw: the list stays', async () => {
    const nodes = Array.from({ length: MAX_DRAWN_NODES + 1 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, name: `svc-${String(i).padStart(3, '0')}`, type: 'http', state: 'ok' }));
    await mount(<GraphView source={createFakeGraphSource({ data: { nodes, edges: [] } })} />, ENG);
    expect(await screen.findByText('Граф слишком большой, чтобы рисовать')).toBeTruthy();
    expect(screen.queryByRole('group', { name: /Карта зависимостей/ })).toBeNull();
    expect(screen.getByRole('table', { name: 'Сервисы' })).toBeTruthy();
  });

  it('empty, error and no-environment states, English', async () => {
    await mount(<GraphView source={createFakeGraphSource({ data: { nodes: [], edges: [] } })} />, ENG);
    expect(await screen.findByText('В окружении нет сервисов')).toBeTruthy();
    cleanup();
    await mount(<GraphView source={createFakeGraphSource({ fail: (c) => (c === 'load' ? new Error('x') : null) })} />, ENG);
    expect(await screen.findByText('Не удалось загрузить граф')).toBeTruthy();
    cleanup();
    await mount(<GraphView source={createFakeGraphSource()} />, { role: 'engineer', environments: [] });
    expect(await screen.findByText('Нет окружений')).toBeTruthy();
    cleanup();
    await mount(<GraphView source={createFakeGraphSource()} />, { role: 'engineer', locale: 'en', environments: [ENV] });
    expect(await screen.findByRole('heading', { level: 1, name: 'Dependency graph' })).toBeTruthy();
  });
});
