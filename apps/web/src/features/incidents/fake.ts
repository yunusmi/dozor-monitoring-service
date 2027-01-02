import { ApiError } from '../../app/public';
import type { CreateBody, IncidentDetailRecord, IncidentEventRecord, IncidentRecord, MemberRecord, ResultPoint, ServiceGraphData, StatusPageState } from './contract';
import { RESULTS_LIMIT, type DetailRequest, type IncidentPage, type IncidentsSource, type ListRequest, type ResultsRequest } from './source';
import { SAMPLE_INCIDENT_ID, sampleContext } from '../postmortem/fake';

export type FakeCall = 'list' | 'get' | 'ack' | 'escalate' | 'resolve' | 'note' | 'statusPage' | 'create' | 'graph' | 'results' | 'members';

export interface FakeIncidents extends IncidentsSource {
  readonly calls: {
    readonly lists: ListRequest[];
    readonly gets: DetailRequest[];
    readonly writes: { call: FakeCall; id: string; key: string; body?: unknown }[];
    /** The environments the graph was asked for. */
    readonly graphs: string[];
    readonly results: ResultsRequest[];
    /** The companies the members were asked for. */
    readonly members: string[];
  };
  /** The incidents as they are now. */
  rows(): readonly IncidentDetailRecord[];
  /** The postmortem of the incident was saved: the server sets `has_postmortem` of the incident (T-232). */
  savePostmortem(id: string): void;
}

export interface FakeOptions {
  /** Called before every call; return an Error to fail it. */
  fail?: (call: FakeCall, id: string) => Error | null;
  /** The clock of the fake (default: Date.now). */
  now?: () => number;
  /** Events per page of `get` (default 200, the contract's); small values test "load more". */
  eventsPerPage?: number;
  /** Id of the member who acts (the session user). */
  actorId?: string;
  /** Ids of the incidents that start with a postmortem (default: the sample's resolved INC-145 and INC-143, whose draft the postmortem fake holds); the others have `has_postmortem` false. */
  postmortems?: readonly string[];
  /** The dependency graph of every environment (default: sampleGraph()). */
  graph?: ServiceGraphData;
  /** Raw results by check id, any order (default: sampleResults(now)); a check without an entry has none. */
  results?: Readonly<Record<string, readonly ResultPoint[]>>;
  /** The members of the company (default: sampleMembers()). */
  members?: readonly MemberRecord[];
  /** How much later than the client's clock the server's now is, for a results window without `to` (default 0). */
  serverLagMs?: number;
}

export const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const ACTOR = '00000000-0000-4000-8000-0000000000c1';
const ENV = uuid(900);
const CHECK_A = uuid(801);
const CHECK_B = uuid(802);
const CHECK_C = uuid(803);
const CHECK_DISK = uuid(804);
const CHECK_SSL = uuid(805);
const CHECK_MAIL = uuid(806);
const CHECK_PG = uuid(807);
const MINUTE = 60_000;

/**
 * The services of the sample (A2 chain): checkout-web -> push-worker -> gateway (root of INC-147) -> postgres-main. gateway, auth and the
 * database carry the ids of the same services in features/services/fake.ts, so the demo links an incident to its service page.
 */
export const SERVICE = {
  gateway: uuid(2),
  push: uuid(702),
  web: uuid(703),
  db: uuid(5),
  mailer: uuid(705),
  auth: uuid(1),
} as const;
/** Members of the sample: the session user (ACTOR), a named colleague, one with an e-mail only. */
export const MEMBER = { igor: uuid(77), oleg: uuid(78) } as const;
/** An id in no members list: a member beyond the list (it stops at 1000) or one removed; never called "former". */
export const UNLISTED = uuid(79);
/** An API token: events of its acts carry the token id as actor_id (api incidents/access.ts), which is in no members list. */
export const API_TOKEN = uuid(80);

/**
 * The dependency graph of the sample. Like the API (services/graph.controller.ts) the nodes have NO `state` by default;
 * `withStates` adds the optional contract field, for the one case that shows it.
 */
export function sampleGraph(withStates = false): ServiceGraphData {
  const node = (id: string, name: string, type: string, state: string) => ({ id, name, type, state: withStates ? state : undefined });
  return {
    nodes: [
      node(SERVICE.gateway, 'gateway', 'http', 'critical'),
      node(SERVICE.push, 'push-worker', 'k8s', 'critical'),
      node(SERVICE.web, 'checkout-web', 'http', 'warning'),
      node(SERVICE.db, 'postgres-main', 'postgres', 'ok'),
      node(SERVICE.mailer, 'mailer', 'http', 'ok'),
      node(SERVICE.auth, 'auth', 'http', 'warning'),
    ],
    edges: [
      { from: SERVICE.web, to: SERVICE.push, source: 'manual', confirmed: true },
      { from: SERVICE.push, to: SERVICE.gateway, source: 'manual', confirmed: true },
      { from: SERVICE.gateway, to: SERVICE.db, source: 'manual', confirmed: true },
      // found by traffic and not confirmed: it takes no part in the chain (Q-39)
      { from: SERVICE.mailer, to: SERVICE.gateway, source: 'traffic', confirmed: false },
    ],
  };
}

/** The newest results of the sample checks: the gateway check fails in two of three locations. */
export function sampleResults(now: number): Record<string, ResultPoint[]> {
  const at = (msAgo: number): string => new Date(now - msAgo).toISOString();
  const point = (msAgo: number, location: string, outcome: 'ok' | 'fail' | 'no_data', status: number | null, latency: number | null, error: string | null): ResultPoint =>
    ({ time: at(msAgo), env_id: ENV, location, ok: outcome === 'ok', outcome, status, latency_ms: latency, error });
  return {
    [CHECK_A]: [
      point(20_000, 'fra', 'fail', 503, 182, 'HTTP 503: fcm: quota exceeded'),
      point(21_000, 'msk', 'ok', 200, 95, null),
      point(22_000, 'hel', 'fail', 503, 204, 'HTTP 503: fcm: quota exceeded'),
      point(50_000, 'fra', 'fail', 503, 176, 'HTTP 503: fcm: quota exceeded'),
    ],
    [CHECK_B]: [point(60_000, 'fra', 'fail', null, 5000, 'timeout 5000 ms')],
    [CHECK_SSL]: [point(5 * MINUTE, 'hel', 'fail', null, 120, 'сертификат истекает через 9 дней')],
    [CHECK_MAIL]: [point(30 * 60 * MINUTE - 2 * MINUTE, 'msk', 'ok', 250, 310, null), point(30 * 60 * MINUTE - 30_000, 'msk', 'fail', null, 5000, 'timeout 5000 ms')],
    // the disk check passes now and had no failure in the window of its resolved incident: the card says so
    [CHECK_DISK]: [point(60_000, 'acme-dc-1', 'ok', null, null, null)],
  };
}

export function sampleMembers(): MemberRecord[] {
  const member = (user_id: string, email: string, name: string | null, role: string): MemberRecord => ({ user_id, email, name, role, env_scope: null, teams: [] });
  return [
    member(ACTOR, 'anna@acme.test', 'Аня Ковалёва', 'owner'),
    member(MEMBER.igor, 'igor@acme.test', 'Игорь Савин', 'engineer'),
    member(MEMBER.oleg, 'oleg@acme.test', null, 'engineer'),
  ];
}

/**
 * Incidents of the demo and of the tests, relative to `now`: one waiting for acknowledgement (its escalation runs), one acknowledged, resolved ones.
 * The last one is INC-143 of the postmortem sample (postmortem/fake.ts): same id, title, environment and times, so in demo mode its
 * postmortem and its incident page are one incident.
 */
export function sampleIncidents(now: number): IncidentDetailRecord[] {
  const at = (msAgo: number): string => new Date(now - msAgo).toISOString();
  const event = (n: number, msAgo: number, type: string, data: Record<string, string | number | boolean | null | string[]>, actor: string | null = null): IncidentEventRecord => ({ id: uuid(2000 + n), at: at(msAgo), type, actor_id: actor, data });
  const base = { escalation_level: 0, manual: false, has_postmortem: false, env_id: ENV, root_check_id: CHECK_A, root_service_id: null, last_notified_at: null, policy_id: null, ai_summary: null };
  return [
    {
      ...base, id: uuid(1), number: 147, severity: 'critical', status: 'triggered', title: 'gateway: /push-api/health отвечает 503', root_service_id: SERVICE.gateway,
      started_at: at(14 * MINUTE), acked_at: null, acked_by: null, resolved_at: null, escalated: false, escalate_at: new Date(now + 4 * MINUTE + 32_000).toISOString(),
      ai_summary: {
        state: 'ready',
        happening: 'Эндпоинт /push-api/health отвечает 503 во всех трёх регионах. Основной API работает.',
        cause: 'Сбой начался через 2 часа после деплоя 1.4.2. В ответе: fcm: quota exceeded.',
        actions: ['Поднять квоту FCM', 'Откатить деплой 1.4.2', 'Сообщить пользователям на статус-странице'],
        sources: ['3 проверки', 'деплой 1.4.2', 'метрики 5xx'],
        updated_at: at(2 * MINUTE),
      },
      events: [
        event(1, 14 * MINUTE, 'opened', { reason: 'Critical, политика «Backend»' }),
        event(2, 14 * MINUTE - 5000, 'notified', { channels: ['push', 'Telegram'], recipient: 'дежурный' }),
        // BUSINESS_LOGIC 4.3: the alerts of the dependents join the incident of the root cause (core writes camelCase)
        event(3, 13 * MINUTE, 'grouped', { checkId: CHECK_B, serviceId: SERVICE.push }),
        event(4, 12 * MINUTE, 'grouped', { checkId: CHECK_C, serviceId: SERVICE.web }),
      ],
      events_next_cursor: null,
      alerts: [
        { check_id: CHECK_A, first_at: at(14 * MINUTE), last_at: at(MINUTE), count: 9 },
        { check_id: CHECK_B, first_at: at(13 * MINUTE), last_at: at(MINUTE), count: 4 },
        { check_id: CHECK_C, first_at: at(12 * MINUTE), last_at: at(MINUTE), count: 2 },
      ],
    },
    {
      ...base, id: uuid(2), number: 146, severity: 'warning', status: 'acknowledged', title: 'SSL auth.acme.test истекает через 9 дней', root_service_id: SERVICE.auth, root_check_id: CHECK_SSL,
      started_at: at(9 * 60 * MINUTE), acked_at: at(8 * 60 * MINUTE), acked_by: uuid(77), resolved_at: null, escalated: false, escalate_at: null,
      events: [
        event(11, 9 * 60 * MINUTE, 'opened', { reason: 'Warning' }),
        event(12, 8 * 60 * MINUTE, 'acked', { source: 'telegram', mtta_ms: 3_600_000 }, uuid(77)),
        event(13, 7 * 60 * MINUTE, 'note', { text: 'certbot не обновил сертификат.\nПроверяю таймер.' }, uuid(77)),
      ],
      events_next_cursor: null,
      alerts: [{ check_id: CHECK_B, first_at: at(9 * 60 * MINUTE), last_at: at(60 * MINUTE), count: 2 }],
    },
    {
      ...base, id: uuid(3), number: 145, severity: 'warning', status: 'resolved', title: 'mailer: timeout 5000 ms', root_service_id: SERVICE.mailer, root_check_id: CHECK_MAIL,
      started_at: at(30 * 60 * MINUTE), acked_at: null, acked_by: null, resolved_at: at(30 * 60 * MINUTE - 2 * MINUTE), escalated: false, escalate_at: null,
      events: [
        event(21, 30 * 60 * MINUTE, 'opened', {}),
        // an API token and an id beyond the members list: neither can be named, the timeline says "a member or an API token"
        event(23, 30 * 60 * MINUTE - MINUTE, 'note', { text: 'Перезапустил mailer' }, API_TOKEN),
        event(24, 30 * 60 * MINUTE - 90_000, 'note', { text: 'Очередь разобрана' }, UNLISTED),
        event(22, 30 * 60 * MINUTE - 2 * MINUTE, 'resolved', { reason: 'auto', mttr_ms: 120_000 }),
      ],
      events_next_cursor: null,
      alerts: [],
    },
    {
      ...base, id: uuid(4), number: 144, severity: 'critical', status: 'resolved', title: 'Диск / на main: 91%', root_check_id: CHECK_DISK,
      started_at: at(72 * 60 * MINUTE), acked_at: at(71 * 60 * MINUTE), acked_by: ACTOR, resolved_at: at(71 * 60 * MINUTE - 20 * MINUTE), escalated: true, escalation_level: 1, escalate_at: null,
      events: [event(31, 72 * 60 * MINUTE, 'opened', {}), event(32, 71 * 60 * MINUTE, 'acked', { source: 'web' }, ACTOR), event(33, 70 * 60 * MINUTE, 'resolved', { reason: 'manual' }, ACTOR)],
      events_next_cursor: null,
      alerts: [],
    },
    postmortemSampleIncident(now),
  ];
}

/**
 * INC-143 of the postmortem sample, at the times of its postmortem timeline for the same clock: sampleContext(now), a few days before
 * the day of `now` (postmortem/fake.ts sampleDay). On the same day as the postmortem fake's SAMPLE_CONTEXT the two show one incident,
 * and a test with a fixed clock gets an INC-143 before that clock, whatever the real date (T-454).
 */
function postmortemSampleIncident(now: number): IncidentDetailRecord {
  const sample = sampleContext(now);
  const { startedAt, ackedAt, resolvedAt } = sample;
  const ms = (from: string, to: string): number => Date.parse(to) - Date.parse(from);
  const event = (n: number, at: string, type: string, data: Record<string, string | number>, actor: string | null = null): IncidentEventRecord => ({ id: uuid(2100 + n), at, type, actor_id: actor, data });
  return {
    id: SAMPLE_INCIDENT_ID, number: sample.number, env_id: sample.envId, root_check_id: CHECK_PG, root_service_id: SERVICE.db, severity: 'critical', status: 'resolved',
    title: sample.title, started_at: startedAt, acked_at: ackedAt, acked_by: ACTOR, resolved_at: resolvedAt, escalated: false, escalation_level: 0, manual: false, has_postmortem: false,
    last_notified_at: null, policy_id: null, escalate_at: null, ai_summary: null,
    events: [
      event(1, startedAt, 'opened', { reason: 'Critical' }),
      event(2, ackedAt ?? startedAt, 'acked', { source: 'web', mtta_ms: ms(startedAt, ackedAt ?? startedAt) }, ACTOR),
      event(3, resolvedAt ?? startedAt, 'resolved', { reason: 'manual', mttr_ms: ms(startedAt, resolvedAt ?? startedAt) }, ACTOR),
    ],
    events_next_cursor: null,
    alerts: [{ check_id: CHECK_PG, first_at: startedAt, last_at: resolvedAt ?? startedAt, count: 6 }],
  };
}

const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('aborted', 'AbortError')); }, { once: true });
  });

/** Stand-in for the API (tests, demo mode): keeps incidents in memory and applies the legal transitions the way the server would. */
export function createFakeIncidentsSource(initial?: readonly IncidentDetailRecord[], options: FakeOptions = {}): FakeIncidents {
  const clock = options.now ?? ((): number => Date.now());
  const actor = options.actorId ?? ACTOR;
  const perPage = options.eventsPerPage ?? 200;
  let rows: IncidentDetailRecord[] = [...(initial ?? sampleIncidents(clock()))];
  let next = 100;
  const withPostmortem = new Set(options.postmortems ?? [uuid(3), SAMPLE_INCIDENT_ID]);
  rows = rows.map((r) => (withPostmortem.has(r.id) ? { ...r, has_postmortem: true } : r));
  const calls: FakeIncidents['calls'] = { lists: [], gets: [], writes: [], graphs: [], results: [], members: [] };
  const graphData = options.graph ?? sampleGraph();
  const resultsBy = options.results ?? sampleResults(clock());
  const memberList = options.members ?? sampleMembers();

  const gate = (call: FakeCall, id: string): void => {
    const failure = options.fail?.(call, id) ?? null;
    if (failure !== null) throw failure;
  };
  const find = (id: string): IncidentDetailRecord => {
    const row = rows.find((r) => r.id === id);
    if (row === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'no such incident' });
    return row;
  };
  const strip = (row: IncidentDetailRecord): IncidentRecord => {
    const incident: IncidentRecord = {
      id: row.id, number: row.number, env_id: row.env_id, root_check_id: row.root_check_id, root_service_id: row.root_service_id, severity: row.severity, status: row.status,
      title: row.title, started_at: row.started_at, acked_at: row.acked_at, acked_by: row.acked_by, resolved_at: row.resolved_at, escalated: row.escalated, escalation_level: row.escalation_level, manual: row.manual, has_postmortem: row.has_postmortem,
      last_notified_at: row.last_notified_at, policy_id: row.policy_id, escalate_at: row.escalate_at, ai_summary: row.ai_summary,
    };
    return incident;
  };
  const change = (id: string, patch: Partial<IncidentDetailRecord>, event: IncidentEventRecord | null): IncidentDetailRecord => {
    const row = find(id);
    const updated: IncidentDetailRecord = { ...row, ...patch, events: event === null ? row.events : [...row.events, event] };
    rows = rows.map((r) => (r.id === id ? updated : r));
    return updated;
  };
  const eventOf = (type: string, data: Record<string, string | number | boolean | null | string[]>): IncidentEventRecord => {
    next += 1;
    return { id: uuid(3000 + next), at: new Date(clock()).toISOString(), type, actor_id: actor, data };
  };
  const illegal = (): ApiError => new ApiError({ code: 'conflict', status: 409, message: 'illegal transition' });
  const record = (call: FakeCall, id: string, key: string, body?: unknown): void => { calls.writes.push({ call, id, key, ...(body === undefined ? {} : { body }) }); };

  return {
    calls,
    rows: () => rows,
    async list(request: ListRequest): Promise<IncidentPage> {
      calls.lists.push(request);
      gate('list', '');
      await pause(0, request.signal);
      const open = (r: IncidentDetailRecord): boolean => r.status !== 'resolved';
      let list = rows.filter((r) => (request.view === 'open' ? open(r) : request.view === 'resolved' ? !open(r) : true));
      // Q-101 (open): the API's interim matches the assignee, lower-cased, against acked_by (who acknowledged), so a triggered one never matches
      if (request.assignee !== null) list = list.filter((r) => r.acked_by?.toLowerCase() === request.assignee?.toLowerCase());
      if (request.from !== null && request.view !== 'open') list = list.filter((r) => Date.parse(r.started_at) >= Date.parse(request.from ?? ''));
      list = [...list].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
      return { items: list.map(strip), nextCursor: null, partial: false };
    },
    async get(request: DetailRequest): Promise<IncidentDetailRecord> {
      calls.gets.push(request);
      gate('get', request.id);
      await pause(0, request.signal);
      const row = find(request.id);
      const start = request.eventsCursor === null ? 0 : Number(request.eventsCursor);
      const page = row.events.slice(start, start + perPage);
      return { ...row, events: page, events_next_cursor: start + perPage < row.events.length ? String(start + perPage) : null };
    },
    savePostmortem(id) {
      change(id, { has_postmortem: true }, null);
    },
    async graph(envId, signal) {
      calls.graphs.push(envId);
      gate('graph', envId);
      await pause(0, signal);
      return graphData;
    },
    async results(request) {
      calls.results.push(request);
      gate('results', request.checkId);
      await pause(0, request.signal);
      // as the server: the environment asked for, `from` (or a day before the end) up to `to` (or now), newest first, at most RESULTS_LIMIT
      // without `to` the server ends the window at ITS now, which runs later than the client's (serverLagMs)
      const end = request.to === null ? clock() + (options.serverLagMs ?? 0) : Date.parse(request.to);
      const start = request.from === null ? end - 86_400_000 : Date.parse(request.from);
      if (!(start < end)) throw new ApiError({ code: 'validation_failed', status: 400, message: 'from must be before to' });
      // as the server (checks/results.ts MAX_SPAN_MS.raw): a raw window longer than 30 days is refused
      if (end - start > 30 * 86_400_000) throw new ApiError({ code: 'validation_failed', status: 400, message: 'the window is longer than the results are kept' });
      return (resultsBy[request.checkId] ?? [])
        .filter((p) => p.env_id === request.envId && Date.parse(p.time) <= end && Date.parse(p.time) >= start)
        .sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
        .slice(0, RESULTS_LIMIT);
    },
    async members(orgId, signal) {
      calls.members.push(orgId);
      gate('members', orgId);
      await pause(0, signal);
      return memberList;
    },
    async ack(id, key) {
      record('ack', id, key);
      gate('ack', id);
      await pause(0);
      const row = find(id);
      if (row.status === 'resolved') throw illegal();
      if (row.status === 'acknowledged') return strip(row);
      return strip(change(id, { status: 'acknowledged', acked_by: actor, acked_at: new Date(clock()).toISOString(), escalate_at: null }, eventOf('acked', { source: 'web', mtta_ms: clock() - Date.parse(row.started_at) })));
    },
    async escalate(id, key, expectLevel) {
      record('escalate', id, key, expectLevel === undefined ? undefined : { expect_level: expectLevel });
      gate('escalate', id);
      await pause(0);
      const row = find(id);
      if (row.status !== 'triggered') throw illegal();
      // another level by now: the answer is the incident as it is, nothing is paged (unchanged: already_applied)
      if (expectLevel !== undefined && expectLevel !== row.escalation_level) return strip(row);
      return strip(change(id, { escalated: true, escalation_level: row.escalation_level + 1, escalate_at: new Date(clock() + 5 * MINUTE).toISOString() }, eventOf('escalated', { index: 1, trigger: 'manual' })));
    },
    async resolve(id, key) {
      record('resolve', id, key);
      gate('resolve', id);
      await pause(0);
      const row = find(id);
      if (row.status === 'resolved') return strip(row);
      return strip(change(id, { status: 'resolved', resolved_at: new Date(clock()).toISOString(), escalate_at: null }, eventOf('resolved', { reason: 'manual', mttr_ms: clock() - Date.parse(row.started_at) })));
    },
    async note(id, text, key) {
      record('note', id, key, { text });
      gate('note', id);
      await pause(0);
      const event = eventOf('note', { text });
      change(id, {}, event);
      return event;
    },
    async statusPage(id, state: StatusPageState, message, key) {
      record('statusPage', id, key, { state, message });
      gate('statusPage', id);
      await pause(0);
      if (find(id).status === 'resolved') throw illegal();
      const event = eventOf('status_page', { state, message });
      change(id, {}, event);
      return event;
    },
    async create(body: CreateBody, key) {
      record('create', '', key, body);
      gate('create', '');
      await pause(0);
      next += 1;
      const created: IncidentDetailRecord = {
        id: uuid(4000 + next), number: 150 + next, env_id: body.env_id, root_check_id: null, root_service_id: body.service_id, severity: body.severity, status: 'triggered',
        title: body.title, started_at: new Date(clock()).toISOString(), acked_at: null, acked_by: null, resolved_at: null, escalated: false, escalation_level: 0, manual: true, has_postmortem: false, last_notified_at: null,
        policy_id: null, escalate_at: null, ai_summary: null, events: [{ id: uuid(5000 + next), at: new Date(clock()).toISOString(), type: 'opened', actor_id: actor, data: {} }], events_next_cursor: null, alerts: [],
      };
      rows = [created, ...rows];
      return strip(created);
    },
  };
}
