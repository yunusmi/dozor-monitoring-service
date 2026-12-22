import { ApiError } from '../../app/public';
import type { CompanyInfo, CompanyMember, CompanyPatch, CompanySource, CompanyUsage } from './source';
import { FAKE_SNAPSHOT } from '../../app/session/fake';

export interface FakeCompany extends CompanySource {
  readonly calls: string[];
  /** Every patch sent, in order (what the screen asked the server to change). */
  readonly patches: CompanyPatch[];
  /** The Idempotency-Key of every attempt to leave, failed ones too. */
  readonly leaves: string[];
  readonly info: () => CompanyInfo;
}

export interface FakeCompanyOptions {
  info?: CompanyInfo;
  members?: readonly CompanyMember[];
  usage?: CompanyUsage | null;
  /** Called before every call (name of the call); returning an error makes the call fail with it. */
  fail?: (call: string) => Error | null;
}

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const SAMPLE_INFO: CompanyInfo = {
  id: uuid(100),
  name: 'PadelApp',
  slug: 'padelapp',
  region: 'eu',
  timezone: 'Europe/Moscow',
  ai_enabled: true,
  mfa_required: false,
  created_at: '2026-06-01T10:00:00.000Z',
};

/** The user of the demo session (app/session/fake.ts): the first member is "you". */
export const ME = FAKE_SNAPSHOT.user.id;

const member = (n: number, name: string, role: string): CompanyMember => ({ user_id: n === 1 ? ME : uuid(n), email: `u${n}@padelapp.club`, name, role, env_scope: null, teams: [] });

export const SAMPLE_MEMBERS: readonly CompanyMember[] = [member(1, 'Вы', 'owner'), member(2, 'Алексей Кузнецов', 'admin'), member(3, 'Игорь Савин', 'engineer')];

export const SAMPLE_USAGE: CompanyUsage = { members: 6, pendingInvites: 1, services: 16, checks: 41, environments: 3, statusPages: 1 };

/** Stand-in for the missing server (tests, the demo mode): one in-memory company. */
export function createFakeCompanySource(options: FakeCompanyOptions = {}): FakeCompany {
  let info = options.info ?? SAMPLE_INFO;
  const members = options.members ?? SAMPLE_MEMBERS;
  const calls: string[] = [];
  const patches: CompanyPatch[] = [];
  const leaves: string[] = [];
  const enter = (call: string): Promise<void> => {
    calls.push(call);
    const failure = options.fail?.(call) ?? null;
    return failure === null ? Promise.resolve() : Promise.reject(failure);
  };
  return {
    calls,
    patches,
    leaves,
    info: () => info,
    async get() { await enter('get'); return info; },
    async update(patch: CompanyPatch) {
      patches.push(patch);
      await enter('update');
      info = { ...info, ...(patch.name === undefined ? {} : { name: patch.name }), ...(patch.timezone === undefined ? {} : { timezone: patch.timezone }), ...(patch.aiEnabled === undefined ? {} : { ai_enabled: patch.aiEnabled }), ...(patch.mfaRequired === undefined ? {} : { mfa_required: patch.mfaRequired }) };
      return info;
    },
    async usage() {
      await enter('usage');
      if (options.usage === null) throw new ApiError({ code: 'not_found', status: 404, message: 'no usage' });
      return options.usage ?? SAMPLE_USAGE;
    },
    async listMembers() { await enter('members'); return members; },
    async leave(key) { leaves.push(key); await enter('leave'); },
  };
}
