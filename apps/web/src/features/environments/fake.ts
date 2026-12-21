import { canRemoveEnvironment } from '@dozor/core/config';
import { ApiError } from '../../app/public';
import type { CopyPreviewRecord, CopyRequest, CreateRequest, EnvironmentRecord } from './contract';
import type { EnvironmentRow, EnvironmentsSource } from './source';
import { normalizeName } from './names';

export interface FakeEnvironments extends EnvironmentsSource {
  readonly calls: {
    readonly list: number;
    readonly previews: CopyRequest[];
    readonly copies: { sourceId: string; request: CopyRequest; key: string }[];
    readonly creates: CreateRequest[];
    readonly renames: { id: string; name: string }[];
    readonly removes: string[];
    readonly restores: string[];
  };
  /** The rows as they are now. */
  rows(): readonly EnvironmentRow[];
}

export interface FakeOptions {
  /** Called before every call; return an Error to fail it. */
  fail?: (call: 'list' | 'archived' | 'create' | 'rename' | 'remove' | 'restore' | 'preview' | 'copy') => Error | null;
  delayMs?: number;
  /** Services of the source environment the preview walks through: `[name, from_url]`. */
  services?: readonly (readonly [string, string])[];
}

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** Q-65: the restore window, as the API counts it. */
const RESTORE_MS = 30 * 86_400_000;
const STAMP = '2026-11-01T10:00:00.000Z';

export const SAMPLE_ENVIRONMENTS: readonly EnvironmentRow[] = [
  { id: uuid(1), name: 'production', key: 'production', oncall_enabled: true, copied_from: null, created_at: STAMP, summary: { services: 11, checks: 41, openIncidents: 1 }, archivedAt: null },
  { id: uuid(2), name: 'staging', key: 'staging', oncall_enabled: false, copied_from: uuid(1), created_at: STAMP, summary: { services: 11, checks: 30, openIncidents: 0 }, archivedAt: null },
  { id: uuid(3), name: 'development', key: 'development', oncall_enabled: false, copied_from: null, created_at: STAMP, summary: { services: 4, checks: 6, openIncidents: 0 }, archivedAt: null },
];

/** Archived on a fixed date; the restore window of Q-65 is 30 days from it. */
export const SAMPLE_ARCHIVED: readonly EnvironmentRow[] = [
  { id: uuid(4), name: 'sandbox', key: 'sandbox', oncall_enabled: false, copied_from: null, created_at: STAMP, summary: null, archivedAt: '2026-11-20T10:00:00.000Z' },
];

export const SAMPLE_SERVICES: readonly (readonly [string, string])[] = [
  ['gateway', 'https://gateway.padelapp.club'],
  ['billing', 'https://billing.padelapp.club'],
  ['legacy-crm', 'https://crm.old-host.example'],
];

function toRecord(row: EnvironmentRow): EnvironmentRecord {
  return { id: row.id, name: row.name, key: row.key, oncall_enabled: row.oncall_enabled, copied_from: row.copied_from, created_at: row.created_at };
}

function conflict(field: string): ApiError {
  return new ApiError({ code: 'conflict', status: 409, message: 'already exists', field });
}

/** Stand-in for the missing API (tests, demo mode): keeps a list in memory, enforces unique names and keys like the server would. */
export function createFakeEnvironmentsSource(initial: readonly EnvironmentRow[] = SAMPLE_ENVIRONMENTS, options: FakeOptions = {}, archivedInitial: readonly EnvironmentRow[] = []): FakeEnvironments {
  let rows: EnvironmentRow[] = [...initial];
  let archived: EnvironmentRow[] = [...archivedInitial];
  let next = 100;
  const calls = { list: 0, previews: [] as CopyRequest[], copies: [] as { sourceId: string; request: CopyRequest; key: string }[], creates: [] as CreateRequest[], renames: [] as { id: string; name: string }[], removes: [] as string[], restores: [] as string[] };
  const services = options.services ?? SAMPLE_SERVICES;

  const gate = async (call: Parameters<NonNullable<FakeOptions['fail']>>[0]): Promise<void> => {
    if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    const failure = options.fail?.(call) ?? null;
    if (failure !== null) throw failure;
  };
  const checkFree = (name: string, key: string, exceptId?: string): void => {
    if (rows.some((r) => r.id !== exceptId && normalizeName(r.name) === normalizeName(name))) throw conflict('body.name');
    if (exceptId === undefined && rows.some((r) => r.key === key)) throw conflict('body.key');
  };
  // what the list counts again after an archive (T-350: the archived list serves no summary; the archive resolved its incidents)
  const kept = new Map<string, EnvironmentRow['summary']>();
  const add = (name: string, key: string, copiedFrom: EnvironmentRow | null): EnvironmentRecord => {
    next += 1;
    // like the server's list (T-350): an empty environment counts zeros; a copy has the services of its source (and their checks,
    // approximated by those of the source) and no incident yet
    const from = copiedFrom?.summary ?? null;
    const summary = copiedFrom === null ? { services: 0, checks: 0, openIncidents: 0 } : from === null ? null : { ...from, openIncidents: 0 };
    const row: EnvironmentRow = { id: uuid(next), name, key, oncall_enabled: false, copied_from: copiedFrom?.id ?? null, created_at: STAMP, summary, archivedAt: null };
    rows = [...rows, row];
    return toRecord(row);
  };
  const sourceOf = (id: string): EnvironmentRow => {
    const row = rows.find((r) => r.id === id);
    if (row === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'no such environment' });
    return row;
  };

  const rewrite = (url: string, from: string, to: string): { url: string; matched: boolean } => {
    // from/to are host patterns with {service}; the service name is the first label of the host in the source
    const host = url.replace(/^https?:\/\//, '');
    const [fromHead = '', fromTail = ''] = from.split('{service}');
    if (from.includes('{service}') && host.startsWith(fromHead) && host.endsWith(fromTail) && host.length > fromHead.length + fromTail.length) {
      const service = host.slice(fromHead.length, host.length - fromTail.length);
      return { url: `https://${to.replace('{service}', service)}`, matched: true };
    }
    return { url, matched: false };
  };

  return {
    calls: { get list() { return calls.list; }, previews: calls.previews, copies: calls.copies, creates: calls.creates, renames: calls.renames, removes: calls.removes, restores: calls.restores },
    rows: () => rows,
    async list() {
      calls.list += 1;
      await gate('list');
      return rows;
    },
    async create(request) {
      calls.creates.push(request);
      await gate('create');
      checkFree(request.name, request.key);
      return add(request.name, request.key, null);
    },
    async rename(id, name) {
      calls.renames.push({ id, name });
      await gate('rename');
      checkFree(name, '', id);
      const row = sourceOf(id);
      rows = rows.map((r) => (r.id === id ? { ...r, name } : r));
      return toRecord({ ...row, name });
    },
    async remove(id) {
      calls.removes.push(id);
      await gate('remove');
      const row = sourceOf(id);
      // like the API: production is never archived (409 invalid_state, field key)
      if (!canRemoveEnvironment(row)) throw new ApiError({ code: 'invalid_state', status: 409, message: 'the production environment cannot be deleted', field: 'key' });
      rows = rows.filter((r) => r.id !== id);
      kept.set(id, row.summary === null ? null : { ...row.summary, openIncidents: 0 });
      const now = Date.now();
      archived = [{ ...row, summary: null, archivedAt: new Date(now).toISOString(), restorableUntil: new Date(now + RESTORE_MS).toISOString() }, ...archived];
    },
    async listArchived() {
      await gate('archived');
      return archived;
    },
    async restore(id) {
      calls.restores.push(id);
      await gate('restore');
      const row = archived.find((r) => r.id === id);
      if (row === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'no such environment' });
      // the 30-day window (409 invalid_state) is not counted here: the fixtures have fixed dates, a test brings the refusal through `fail`
      checkFree(row.name, row.key);
      archived = archived.filter((r) => r.id !== id);
      rows = [...rows, { ...row, summary: kept.get(id) ?? null, archivedAt: null, restorableUntil: null }];
      return toRecord(row);
    },
    async previewCopy(sourceId, request): Promise<CopyPreviewRecord> {
      calls.previews.push(request);
      await gate('preview');
      sourceOf(sourceId);
      // the preview creates nothing, but the name is already known to be taken: say so early, like the server does
      checkFree(request.name, request.key);
      return {
        items: services.map(([name, url], i) => {
          const r = rewrite(url, request.rewrite.from, request.rewrite.to);
          return { service_id: uuid(500 + i), service_name: name, from_url: url, to_url: r.url, matched: r.matched };
        }),
      };
    },
    async copy(sourceId, request, key) {
      calls.copies.push({ sourceId, request, key });
      await gate('copy');
      const source = sourceOf(sourceId);
      checkFree(request.name, request.key);
      return add(request.name, request.key, source);
    },
  };
}
