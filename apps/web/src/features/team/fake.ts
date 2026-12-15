import { ApiError } from '../../app/public';
import { DEMO_USER_ID, demoEnv } from '../../app/session/fake';
import type { InviteInput, IssuedToken, MemberPatch, TeamInvite, TeamMember, TeamSource, TeamToken, TokenInput } from './source';

export interface FakeTeam extends TeamSource {
  readonly calls: string[];
  readonly members: TeamMember[];
  readonly invites: TeamInvite[];
  readonly tokens: TeamToken[];
}

export interface FakeTeamOptions {
  members?: readonly TeamMember[];
  invites?: readonly TeamInvite[];
  tokens?: readonly TeamToken[];
  /** Called before every call (name of the call); returning an error makes the call fail with it. */
  fail?: (call: string) => Error | null;
  delayMs?: number;
  /** The value of the next created token (a test needs to know what to look for). */
  tokenValue?: string;
  now?: () => number;
}

const DAY = 86_400_000;

/** Stand-in for the missing server (tests, the demo mode): an in-memory company that follows the same rules as the screens. */
export function createFakeTeamSource(options: FakeTeamOptions = {}): FakeTeam {
  const members = [...(options.members ?? SAMPLE_MEMBERS)];
  const invites = [...(options.invites ?? sampleInvites(Date.now()))];
  const tokens = [...(options.tokens ?? sampleTokens(Date.now()))];
  const calls: string[] = [];
  const now = options.now ?? Date.now;
  let counter = 0;

  async function enter(call: string): Promise<void> {
    calls.push(call);
    if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    const failure = options.fail?.(call) ?? null;
    if (failure !== null) throw failure;
  }
  const notFound = (): ApiError => new ApiError({ code: 'not_found', status: 404, message: 'not found' });
  const inviteFrom = (input: InviteInput, id: string): TeamInvite => ({
    id,
    email: input.email,
    role: input.role,
    env_scope: input.envScope === null ? null : [...input.envScope],
    // as the server stores them: without repeats, the first kept
    teams: [...new Set(input.teams)],
    expires_at: new Date(now() + 7 * DAY).toISOString(),
    accepted_at: null,
  });

  return {
    calls,
    members,
    invites,
    tokens,
    async listMembers() {
      await enter('listMembers');
      return members.map((m) => ({ ...m }));
    },
    async updateMember(userId: string, patch: MemberPatch) {
      await enter('updateMember');
      const i = members.findIndex((m) => m.user_id === userId);
      const current = members[i];
      if (current === undefined) throw notFound();
      const next: TeamMember = { ...current, ...(patch.role === undefined ? {} : { role: patch.role }), ...(patch.envScope === undefined ? {} : { env_scope: patch.envScope === null ? null : [...patch.envScope] }) };
      members[i] = next;
      return next;
    },
    async removeMember(userId: string) {
      await enter('removeMember');
      const i = members.findIndex((m) => m.user_id === userId);
      if (i < 0) throw notFound();
      members.splice(i, 1);
      // the contract: created_by is null when the creator has left; the tokens themselves stay
      for (let k = 0; k < tokens.length; k += 1) {
        const t = tokens[k];
        if (t !== undefined && t.created_by === userId) tokens[k] = { ...t, created_by: null };
      }
    },
    async listInvites() {
      await enter('listInvites');
      return invites.map((i) => ({ ...i }));
    },
    async createInvite(input: InviteInput) {
      await enter('createInvite');
      counter += 1;
      const invite = inviteFrom(input, `inv-new-${counter}`);
      invites.push(invite);
      return invite;
    },
    async resendInvite(id: string) {
      await enter('resendInvite');
      const i = invites.findIndex((x) => x.id === id);
      const current = invites[i];
      if (current === undefined) throw notFound();
      const next = { ...current, expires_at: new Date(now() + 7 * DAY).toISOString() };
      invites[i] = next;
      return next;
    },
    async revokeInvite(id: string) {
      await enter('revokeInvite');
      const i = invites.findIndex((x) => x.id === id);
      if (i < 0) throw notFound();
      invites.splice(i, 1);
    },
    async listTokens() {
      await enter('listTokens');
      return tokens.map((t) => ({ ...t }));
    },
    async createToken(input: TokenInput): Promise<IssuedToken> {
      await enter('createToken');
      counter += 1;
      const value = options.tokenValue ?? `dz_demo_${String(counter).padStart(2, '0')}${Math.random().toString(36).slice(2, 14)}`;
      const token: TeamToken = {
        id: `tok-new-${counter}`,
        name: input.name,
        scopes: [...input.scopes],
        env_scope: input.envScope === null ? null : [...input.envScope],
        expires_at: input.expiresAt,
        last_used_at: null,
        created_by: ME,
        prefix: value.slice(0, 8),
      };
      // the server keeps a hash: this stand-in keeps nothing of the value
      tokens.push(token);
      return { token, value };
    },
    async revokeToken(id: string) {
      await enter('revokeToken');
      const i = tokens.findIndex((x) => x.id === id);
      if (i < 0) throw notFound();
      tokens.splice(i, 1);
    },
  };
}

// ---- sample data (the demo mode and the tests) ------------------------------------------------------------------------------
export const ME = DEMO_USER_ID;
export const ENV_PROD = demoEnv('production');
export const ENV_STAGING = demoEnv('staging');
export const ENV_DEV = 'e-dev';

function member(user_id: string, name: string | null, email: string, role: string, env_scope: string[] | null, teams: string[]): TeamMember {
  return { user_id, name, email, role, env_scope, teams };
}

export const SAMPLE_MEMBERS: readonly TeamMember[] = [
  member(ME, 'Вы', 'you@padelapp.club', 'owner', null, ['Backend']),
  member('u-anya', 'Аня Ковалёва', 'anya@padelapp.club', 'admin', null, ['Backend']),
  member('u-igor', 'Игорь Савин', 'igor@padelapp.club', 'engineer', [ENV_PROD, ENV_STAGING], ['Backend', 'Platform']),
  member('u-mark', 'Марк Лебедев', 'mark@padelapp.club', 'engineer', null, ['ML']),
  member('u-olya', 'Оля Петрова', 'olya@padelapp.club', 'viewer', [ENV_STAGING], ['Поддержка']),
];

export function sampleInvites(now: number): TeamInvite[] {
  return [
    { id: 'inv-dima', email: 'dima@padelapp.club', role: 'engineer', env_scope: null, teams: ['Backend'], expires_at: new Date(now + 5 * DAY).toISOString(), accepted_at: null },
    { id: 'inv-old', email: 'stas@padelapp.club', role: 'viewer', env_scope: [ENV_STAGING], teams: [], expires_at: new Date(now - 2 * DAY).toISOString(), accepted_at: null },
  ];
}

export function sampleTokens(now: number): TeamToken[] {
  const token = (id: string, name: string, prefix: string, scopes: string[], env: string[] | null, exp: number | null, used: number | null, by: string | null): TeamToken => ({
    id,
    name,
    prefix,
    scopes,
    env_scope: env,
    expires_at: exp === null ? null : new Date(now + exp * DAY).toISOString(),
    last_used_at: used === null ? null : new Date(now - used * DAY).toISOString(),
    created_by: by,
  });
  return [
    token('tok-ci', 'GitLab CI · деплои', 'dz_ci_7f', ['deploys:write'], [ENV_PROD, ENV_STAGING], 300, 0.1, 'u-anya'),
    token('tok-tf', 'Terraform', 'dz_tf_a0', ['services:write', 'checks:write'], null, null, 1, 'u-anya'),
    token('tok-gf', 'Grafana datasource', 'dz_rd_3d', ['metrics:read'], null, 90, 0.001, ME),
    token('tok-support', 'Скрипт поддержки', 'dz_rd_b1', ['incidents:read'], [ENV_PROD], 5, 30, 'u-igor'),
  ];
}
