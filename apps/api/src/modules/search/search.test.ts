// GET /search without a database: the route and the pure rules of match.ts. The SQL, the scope and the isolation run in
// search.integration.ts.
import 'reflect-metadata';
import { SEARCH_KINDS, SearchResult, type SearchHit, type SearchKind } from '@dozor/contracts/search';
import { describe, expect, it } from 'vitest';
import { checkRoutes, routesOfModule } from '../../app/route.ts';
import { apiModule } from './module.ts';
import { allocate, assemble, byMatch, incidentNumberOf, matchAt, needleOf, placesOf } from './match.ts';

const ENV_A = '0190a5b0-0000-7000-8000-00000000000a';
const ENV_B = '0190a5b0-0000-7000-8000-00000000000b';

describe('the route', () => {
  it('is GET /search with the descriptor of the contracts', () => {
    const routes = routesOfModule(apiModule.module);
    expect(() => checkRoutes(routes)).not.toThrow();
    expect(routes.map((r) => `${r.endpoint.id} ${r.endpoint.method} ${r.endpoint.path}`)).toEqual(['search.get GET /api/v1/search']);
    expect(apiModule.name).toBe('search');
  });
});

describe('the text', () => {
  it('is trimmed and lower case, also outside Latin', () => {
    expect(needleOf('  GateWay \t')).toBe('gateway');
    expect(needleOf('ОСНОВНОЕ')).toBe('основное');
    expect(needleOf('   ')).toBe('');
  });

  it('names an incident number as 147, #147, INC-147 or inc 147, and nothing else', () => {
    for (const q of ['147', '#147', 'inc-147', 'INC-147', 'inc147', 'inc 147']) expect(incidentNumberOf(q), q).toBe(147);
    for (const q of ['', '0', '#0', 'inc-', '14 7', '147a', 'gateway 147', '-147', '1.5', '1e3', '1234567890', '٣']) expect(incidentNumberOf(q), q).toBeNull();
    expect(incidentNumberOf('999999999')).toBe(999_999_999);
  });

  it('matches a substring without regard to case and says where', () => {
    expect(matchAt('Gateway', 'gate')).toBe(0);
    expect(matchAt('api-gateway', 'gate')).toBe(4);
    expect(matchAt('GET /push-api/health', 'push')).toBe(5);
    expect(matchAt('gateway', 'gates')).toBe(-1);
    expect(matchAt('gateway', '')).toBe(-1);
  });

  it('orders a name that starts with the text first, then by name, then by id', () => {
    const rows = [
      { id: '3', label: 'api-gateway' },
      { id: '2', label: 'Gateway' },
      { id: '1', label: 'gateway' },
      { id: '4', label: 'gate' },
      { id: '5', label: 'b-gate' },
    ];
    expect([...rows].sort(byMatch('gate')).map((r) => r.id)).toEqual(['4', '1', '2', '3', '5']);
  });
});

describe('one hit per environment', () => {
  it('every environment the object is seen in, or the asked one only', () => {
    expect(placesOf([ENV_A, ENV_B], null)).toEqual([ENV_A, ENV_B]);
    expect(placesOf([ENV_A, ENV_B], ENV_B)).toEqual([ENV_B]);
    expect(placesOf([ENV_A], ENV_B)).toEqual([]);
  });

  it('an object seen in no environment is one hit without one, never when an environment is asked', () => {
    expect(placesOf([], null)).toEqual([null]);
    expect(placesOf([], ENV_A)).toEqual([]);
  });
});

describe('sharing the answer between the kinds', () => {
  it('takes every kind up to its limit when the answer has room', () => {
    expect(allocate([3, 2, 0, 1], 10, 20)).toEqual([3, 2, 0, 1]);
    expect(allocate([15, 15, 15, 15], 10, 50)).toEqual([10, 10, 10, 10]);
  });

  it('a short answer still shows every kind with hits: one of each in turn', () => {
    expect(allocate([10, 10, 10, 10], 10, 20)).toEqual([5, 5, 5, 5]);
    expect(allocate([10, 1, 10, 0], 10, 5)).toEqual([2, 1, 2, 0]);
    expect(allocate([10, 10, 10, 10], 10, 3)).toEqual([1, 1, 1, 0]);
    expect(allocate([10, 10, 10, 10], 1, 20)).toEqual([1, 1, 1, 1]);
    expect(allocate([1, 0, 0, 0], 10, 1)).toEqual([1, 0, 0, 0]);
  });

  it('broken numbers give nothing, never a negative or endless share', () => {
    expect(allocate([Number.NaN, -1, Number.POSITIVE_INFINITY, 2.5], 10, 20)).toEqual([0, 0, 0, 0]);
    expect(allocate([5, 5], 10, 0)).toEqual([0, 0]);
    expect(allocate([5, 5], 10, Number.NaN)).toEqual([0, 0]);
    expect(allocate([5, 5], -3, 20)).toEqual([0, 0]);
  });

  const hits = (kind: SearchKind, n: number): SearchHit[] =>
    Array.from({ length: n }, (_, i) => ({
      type: kind,
      id: `0190a5b0-0000-7000-8000-${String(i).padStart(12, '0')}`,
      title: `${kind} ${String(i)}`,
      env_id: null,
      env_name: null,
      service_id: null,
      service_name: null,
      number: kind === 'incident' ? i + 1 : null,
      status: kind === 'incident' ? 'triggered' : null,
    }));

  it('groups the kept hits in the order of the kinds, keeps the order inside a kind, and fits the contract', () => {
    const answer = assemble({ schedule: hits('schedule', 2), check: hits('check', 1), incident: hits('incident', 3), service: hits('service', 2) }, 10, 20, false);
    expect(answer.items.map((h) => h.type)).toEqual(['service', 'service', 'incident', 'incident', 'incident', 'check', 'schedule', 'schedule']);
    expect(answer.items.filter((h) => h.type === 'incident').map((h) => h.number)).toEqual([1, 2, 3]);
    expect(answer.truncated).toBe(false);
    expect(SearchResult.safeParse(answer).success).toBe(true);
  });

  it('is truncated when a kind lost hits to its limit or to the answer, or when a part was not searched', () => {
    expect(assemble({ service: hits('service', 11), incident: [], check: [], schedule: [] }, 10, 20, false)).toMatchObject({ truncated: true });
    expect(assemble({ service: hits('service', 11), incident: [], check: [], schedule: [] }, 10, 20, false).items).toHaveLength(10);
    const full = assemble({ service: hits('service', 10), incident: hits('incident', 10), check: hits('check', 10), schedule: hits('schedule', 10) }, 10, 20, false);
    expect(full.items).toHaveLength(20);
    expect(full.truncated).toBe(true);
    expect(SEARCH_KINDS.map((k) => full.items.filter((h) => h.type === k).length)).toEqual([5, 5, 5, 5]);
    expect(assemble({ service: hits('service', 1), incident: [], check: [], schedule: [] }, 10, 20, true).truncated).toBe(true);
    expect(assemble({ service: hits('service', 10), incident: [], check: [], schedule: [] }, 10, 20, false).truncated).toBe(false);
  });
});
