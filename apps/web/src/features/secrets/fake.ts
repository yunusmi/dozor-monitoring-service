import { ApiError } from '../../app/public';
import type { CreateSecretInput, SecretRow, SecretsSource, SecretValueWrite } from './source';

export interface FakeSecrets extends SecretsSource {
  /** What the "server" holds, never handed out through the source (a test may check that a value was really sent). */
  sentValueFor(id: string, envId: string | null): string | undefined;
  readonly calls: string[];
}

export interface FakeOptions {
  delayMs?: number;
  /** An error for the next calls of the named action ("list", "create", "replace", "remove"); null = work. */
  fail?: (action: string) => Error | null;
}

/** Stand-in for the missing API (tests, demo mode). Keeps values in a private map: `list()` has no way to return one. */
export function createFakeSecretsSource(initial: readonly SecretRow[], options: FakeOptions = {}): FakeSecrets {
  let rows = [...initial];
  const values = new Map<string, string>();
  const calls: string[] = [];
  let next = 1;
  const slot = (id: string, envId: string | null) => `${id}\u0000${envId ?? ''}`;
  const enter = async (action: string): Promise<void> => {
    calls.push(action);
    if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
    const failure = options.fail?.(action) ?? null;
    if (failure !== null) throw failure;
  };
  const store = (id: string, writes: readonly SecretValueWrite[]) => { for (const w of writes) values.set(slot(id, w.envId), w.value); };
  const envsOf = (existing: readonly (string | null)[], writes: readonly SecretValueWrite[]) => {
    const set = new Set(existing);
    for (const w of writes) set.add(w.envId);
    return [...set];
  };
  return {
    calls,
    sentValueFor: (id, envId) => values.get(slot(id, envId)),
    async list() {
      await enter('list');
      return rows;
    },
    async create(input: CreateSecretInput) {
      await enter('create');
      if (rows.some((r) => r.name === input.name)) throw new ApiError({ code: 'conflict', status: 409, message: 'conflict' });
      const row: SecretRow = { id: `sec-${String(next++)}`, name: input.name, type: input.type, usedBy: [], valueEnvIds: input.values.map((v) => v.envId), updatedAt: new Date().toISOString() };
      store(row.id, input.values);
      rows = [...rows, row];
      return row;
    },
    async replaceValues(id, writes) {
      await enter('replace');
      const old = rows.find((r) => r.id === id);
      if (old === undefined) throw new Error('not found');
      const row: SecretRow = { ...old, valueEnvIds: envsOf(old.valueEnvIds, writes), updatedAt: new Date().toISOString() };
      store(id, writes);
      rows = rows.map((r) => (r.id === id ? row : r));
      return row;
    },
    async remove(id) {
      await enter('remove');
      rows = rows.filter((r) => r.id !== id);
    },
  };
}

/** Demo rows (the mockup of S6), environments of the demo session. */
export const SAMPLE_SECRETS: readonly SecretRow[] = [
  { id: 'sec-pg', name: 'pg-monitor-password', type: 'password', usedBy: ['chk-1', 'chk-2'], valueEnvIds: ['00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000b2'], updatedAt: '2026-11-12T09:00:00Z' },
  { id: 'sec-ca', name: 'yc-root-ca', type: 'ca_cert', usedBy: ['chk-1', 'chk-3', 'chk-4'], valueEnvIds: [null], updatedAt: '2026-10-03T09:00:00Z' },
  { id: 'sec-redis', name: 'redis-password', type: 'password', usedBy: ['chk-3'], valueEnvIds: ['00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000b2'], updatedAt: '2026-10-03T09:00:00Z' },
  { id: 'sec-rmq', name: 'rabbitmq-admin', type: 'login', usedBy: ['chk-5'], valueEnvIds: ['00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000b2'], updatedAt: '2026-10-03T09:00:00Z' },
  { id: 'sec-tg', name: 'telegram-bot-token', type: 'token', usedBy: [], valueEnvIds: [null], updatedAt: '2026-09-28T09:00:00Z' },
  { id: 'sec-gw', name: 'gateway-health-token', type: 'token', usedBy: ['chk-6'], valueEnvIds: ['00000000-0000-4000-8000-0000000000b1'], updatedAt: '2026-12-02T09:00:00Z' },
];
