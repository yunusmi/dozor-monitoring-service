import { ApiError } from '../../app/public';
import type { CreateBody, IncidentDetailRecord, IncidentEventRecord, IncidentRecord, StatusPageState } from './contract';
import type { DetailRequest, IncidentPage, IncidentsSource, ListRequest } from './source';

export type FakeCall = 'list' | 'get' | 'ack' | 'escalate' | 'resolve' | 'note' | 'statusPage' | 'create';

export interface FakeIncidents extends IncidentsSource {
  readonly calls: {
    readonly lists: ListRequest[];
    readonly gets: DetailRequest[];
    readonly writes: { call: FakeCall; id: string; key: string; body?: unknown }[];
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
  /** Ids of the incidents that start with a postmortem (default: the sample's resolved INC-145); the others have `has_postmortem` false. */
  postmortems?: readonly string[];
}

export const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const ACTOR = '00000000-0000-4000-8000-0000000000c1';
const ENV = uuid(900);
const CHECK_A = uuid(801);
const CHECK_B = uuid(802);
const MINUTE = 60_000;

/** Incidents of the demo and of the tests, relative to `now`: one waiting for acknowledgement (its escalation runs), one acknowledged, resolved ones. */
export function sampleIncidents(now: number): IncidentDetailRecord[] {
  const at = (msAgo: number): string => new Date(now - msAgo).toISOString();
  const event = (n: number, msAgo: number, type: string, data: Record<string, string | number | boolean | null | string[]>, actor: string | null = null): IncidentEventRecord => ({ id: uuid(2000 + n), at: at(msAgo), type, actor_id: actor, data });
  const base = { escalation_level: 0, manual: false, has_postmortem: false, env_id: ENV, root_check_id: CHECK_A, root_service_id: null, last_notified_at: null, policy_id: null, ai_summary: null };
  return [
    {
      ...base, id: uuid(1), number: 147, severity: 'critical', status: 'triggered', title: 'gateway: /push-api/health отвечает 503',
      started_at: at(14 * MINUTE), acked_at: null, acked_by: null, resolved_at: null, escalated: false, escalate_at: new Date(now + 4 * MINUTE + 32_000).toISOString(),
      ai_summary: {
        happening: 'Эндпоинт /push-api/health отвечает 503 во всех трёх регионах. Основной API работает.',
        cause: 'Сбой начался через 2 часа после деплоя 1.4.2. В ответе: fcm: quota exceeded.',
        actions: ['Поднять квоту FCM', 'Откатить деплой 1.4.2', 'Сообщить пользователям на статус-странице'],
        sources: ['3 проверки', 'деплой 1.4.2', 'метрики 5xx'],
        updated_at: at(2 * MINUTE),
      },
      events: [
        event(1, 14 * MINUTE, 'opened', { reason: 'Critical, политика «Backend»' }),
        event(2, 14 * MINUTE - 5000, 'notified', { channels: ['push', 'Telegram'], recipient: 'дежурный' }),
      ],
      events_next_cursor: null,
      alerts: [{ check_id: CHECK_A, first_at: at(14 * MINUTE), last_at: at(MINUTE), count: 9 }, { check_id: CHECK_B, first_at: at(13 * MINUTE), last_at: at(MINUTE), count: 4 }],
    },
    {
      ...base, id: uuid(2), number: 146, severity: 'warning', status: 'acknowledged', title: 'SSL auth.padelapp.club истекает через 9 дней',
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
      ...base, id: uuid(3), number: 145, severity: 'warning', status: 'resolved', title: 'mailer: timeout 5000 ms',
      started_at: at(30 * 60 * MINUTE), acked_at: null, acked_by: null, resolved_at: at(30 * 60 * MINUTE - 2 * MINUTE), escalated: false, escalate_at: null,
      events: [event(21, 30 * 60 * MINUTE, 'opened', {}), event(22, 30 * 60 * MINUTE - 2 * MINUTE, 'resolved', { reason: 'auto', mttr_ms: 120_000 })],
      events_next_cursor: null,
      alerts: [],
    },
    {
      ...base, id: uuid(4), number: 144, severity: 'critical', status: 'resolved', title: 'Диск / на main: 91%',
      started_at: at(72 * 60 * MINUTE), acked_at: at(71 * 60 * MINUTE), acked_by: ACTOR, resolved_at: at(71 * 60 * MINUTE - 20 * MINUTE), escalated: true, escalation_level: 1, escalate_at: null,
      events: [event(31, 72 * 60 * MINUTE, 'opened', {}), event(32, 71 * 60 * MINUTE, 'acked', { source: 'web' }, ACTOR), event(33, 70 * 60 * MINUTE, 'resolved', { reason: 'manual' }, ACTOR)],
      events_next_cursor: null,
      alerts: [],
    },
  ];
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
  const withPostmortem = new Set(options.postmortems ?? [uuid(3)]);
  rows = rows.map((r) => (withPostmortem.has(r.id) ? { ...r, has_postmortem: true } : r));
  const calls: FakeIncidents['calls'] = { lists: [], gets: [], writes: [] };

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
