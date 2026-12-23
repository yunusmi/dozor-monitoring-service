import { demoEnv } from '../../app/session/fake';
import { EMPTY_SECTIONS, type IncidentContext, type Person, type PostmortemInput, type PostmortemRecord, type PostmortemSource } from './source';

export const SAMPLE_INCIDENT_ID = '0b0a5f1e-1111-4a6e-9a11-000000000143';
export const SAMPLE_ENV_ID = demoEnv('production');
export const SAMPLE_OWNER_ID = '0b0a5f1e-3333-4a6e-9a11-000000000002';

const DAY_MS = 86_400_000;
/** How many days before today INC-143 happened: well inside the default 30-day list of the incidents page. */
export const SAMPLE_DAYS_AGO = 6;

/**
 * The day of INC-143 for the clock `now`: midnight UTC `SAMPLE_DAYS_AGO` days before the day of `now`. The sample keeps its clock times
 * (14:02 UTC, as its summary says) and moves with the calendar, so it never drops out of the incidents list (T-297: fixed dates did).
 */
export function sampleDay(now: number): number {
  return (Math.floor(now / DAY_MS) - SAMPLE_DAYS_AGO) * DAY_MS;
}

/** The postmortem timeline of INC-143 on the day of `now` (see sampleDay). */
export function sampleContext(now: number): IncidentContext {
  const day = sampleDay(now);
  const at = (hours: number, minutes: number, seconds = 0): string => new Date(day + ((hours * 60 + minutes) * 60 + seconds) * 1000).toISOString();
  return {
    id: SAMPLE_INCIDENT_ID,
    number: 143,
    title: 'postgresql: connection refused',
    envId: SAMPLE_ENV_ID,
    startedAt: at(14, 2),
    ackedAt: at(14, 3, 12),
    resolvedAt: at(14, 24),
    events: [
      { id: 'e1', at: at(13, 58), type: 'note', detail: 'Деплой external 2.8' },
      { id: 'e2', at: at(14, 2), type: 'opened', detail: 'postgresql: connection refused' },
      { id: 'e3', at: at(14, 2, 10), type: 'grouped', detail: '6 алертов' },
      { id: 'e4', at: at(14, 3, 12), type: 'acked', detail: '' },
      { id: 'e5', at: at(14, 4), type: 'status_page', detail: 'Сбой входа' },
      { id: 'e6', at: at(14, 24), type: 'resolved', detail: '' },
    ],
  };
}

/**
 * The clock of the sample, read ONCE when the module loads: the demo and a test run see one INC-143 (the incidents fake takes its times
 * from SAMPLE_CONTEXT), whatever their own clocks do later.
 */
const LOADED_AT = Date.now();
export const SAMPLE_CONTEXT: IncidentContext = sampleContext(LOADED_AT);

export const SAMPLE_POSTMORTEM: PostmortemRecord = {
  id: '0b0a5f1e-4444-4a6e-9a11-000000000001',
  incidentId: SAMPLE_INCIDENT_ID,
  status: 'draft',
  sections: {
    summary: 'В 14:02 Postgres перестал принимать подключения: закончились слоты `max_connections`.\n\nDozor сгруппировал 6 алертов в один инцидент.',
    impact: '',
    rootCause: 'Размер пула вырос с 10 до 50 на под:\n- 6 подов дают 300 подключений\n- лимит равен 200',
    resolution: 'Откатили **external** до 2.7.',
    lessons: 'Группировка по зависимостям: один алерт вместо шести.',
  },
  tasks: [
    { title: 'Вернуть пул external к 10, вынести в конфиг', ownerId: SAMPLE_OWNER_ID, done: true },
    { title: 'Добавить проверку: занято подключений Postgres > 80%', ownerId: null, done: false },
  ],
  updatedAt: new Date(sampleDay(LOADED_AT) + 15 * 3_600_000).toISOString(),
};

export const SAMPLE_PEOPLE: readonly Person[] = [{ id: SAMPLE_OWNER_ID, name: 'Марк Л.' }];

export const AI_SECTIONS = { ...EMPTY_SECTIONS, summary: 'Черновик ИИ: что случилось.', rootCause: 'Черновик ИИ: причина.' };

export interface FakeOptions {
  readonly postmortem?: PostmortemRecord | null;
  readonly context?: IncidentContext;
  readonly people?: readonly Person[];
  readonly delayMs?: number;
  /** The incidents fake: a save sets `has_postmortem` of the incident there, as the server does (T-232), so the link shows up. */
  readonly incidents?: { savePostmortem(id: string): void };
  /** An error for the named call ("context", "get", "save", "draft", "people"); null = work. */
  readonly fail?: (action: string) => Error | null;
}

export interface FakePostmortem extends PostmortemSource {
  readonly calls: string[];
  readonly saves: PostmortemInput[];
  readonly draftKeys: string[];
  stored(): PostmortemRecord | null;
}

/** Stand-in for the missing API (tests, demo mode). */
export function createFakePostmortemSource(options: FakeOptions = {}): FakePostmortem {
  let record: PostmortemRecord | null = options.postmortem === undefined ? SAMPLE_POSTMORTEM : options.postmortem;
  const calls: string[] = [];
  const saves: PostmortemInput[] = [];
  const draftKeys: string[] = [];
  const enter = async (action: string): Promise<void> => {
    calls.push(action);
    if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
    const failure = options.fail?.(action) ?? null;
    if (failure !== null) throw failure;
  };
  return {
    calls,
    saves,
    draftKeys,
    stored: () => record,
    async context() {
      await enter('context');
      return options.context ?? SAMPLE_CONTEXT;
    },
    async get() {
      await enter('get');
      return record;
    },
    async save(incidentId, input) {
      await enter('save');
      saves.push(input);
      record = { id: record?.id ?? SAMPLE_POSTMORTEM.id, incidentId, status: input.status, sections: input.sections, tasks: input.tasks, updatedAt: new Date().toISOString() };
      options.incidents?.savePostmortem(incidentId);
      return record;
    },
    async draft(incidentId, key) {
      draftKeys.push(key);
      await enter('draft');
      return { id: SAMPLE_POSTMORTEM.id, incidentId, status: 'draft', sections: AI_SECTIONS, tasks: [], updatedAt: new Date().toISOString() };
    },
    async people() {
      await enter('people');
      return options.people ?? SAMPLE_PEOPLE;
    },
  };
}
