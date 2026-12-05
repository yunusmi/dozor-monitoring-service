import { demoEnv } from '../../app/session/fake';
import { EMPTY_SECTIONS, type IncidentContext, type Person, type PostmortemInput, type PostmortemRecord, type PostmortemSource } from './source';

export const SAMPLE_INCIDENT_ID = '0b0a5f1e-1111-4a6e-9a11-000000000143';
export const SAMPLE_ENV_ID = demoEnv('production');
export const SAMPLE_OWNER_ID = '0b0a5f1e-3333-4a6e-9a11-000000000002';

export const SAMPLE_CONTEXT: IncidentContext = {
  id: SAMPLE_INCIDENT_ID,
  number: 143,
  title: 'postgresql: connection refused',
  envId: SAMPLE_ENV_ID,
  startedAt: '2026-11-24T14:02:00.000Z',
  ackedAt: '2026-11-24T14:03:12.000Z',
  resolvedAt: '2026-11-24T14:24:00.000Z',
  events: [
    { id: 'e1', at: '2026-11-24T13:58:00.000Z', type: 'note', detail: 'Деплой external 2.8' },
    { id: 'e2', at: '2026-11-24T14:02:00.000Z', type: 'opened', detail: 'postgresql: connection refused' },
    { id: 'e3', at: '2026-11-24T14:02:10.000Z', type: 'grouped', detail: '6 алертов' },
    { id: 'e4', at: '2026-11-24T14:03:12.000Z', type: 'acked', detail: '' },
    { id: 'e5', at: '2026-11-24T14:04:00.000Z', type: 'status_page', detail: 'Сбой входа' },
    { id: 'e6', at: '2026-11-24T14:24:00.000Z', type: 'resolved', detail: '' },
  ],
};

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
  updatedAt: '2026-11-24T15:00:00.000Z',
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
