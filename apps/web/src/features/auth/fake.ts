import { ApiError } from '../../app/public';
// The one import outside app/public: the demo marker that the production build searches for (app/build/demo-guard.ts). The fake source
// carries it, so a bundle that contains the fake always contains the marker and the build fails, instead of relying on tree-shaking.
import { MARKER } from '../../app/demo/marker';
import { ATTEMPTS_LEFT_HEADER } from './contract';
import type { AuthSessionDevice, LoginPayload, AuthSource, AuthUser, InvitePreview, MeProfile } from './source';

export interface FakeAuthOptions {
  readonly delayMs?: number;
  readonly mfaRequired?: boolean;
  readonly mfaEnabled?: boolean;
  readonly validCode?: string;
  readonly validBackupCode?: string;
  readonly validResetToken?: string;
  readonly validInviteToken?: string;
  /** Overrides of the sample invite preview. */
  readonly invitePreview?: Partial<InvitePreview>;
  readonly failWith?: () => Error | null;
  /** The path the fake OAuth callback answers with (as the server's state would carry it); absent = no `next` in the answer. */
  readonly oauthNext?: string;
  /**
   * verify-email: whether a password sent with the code is the stored one (default true). false plays someone else having signed up
   * with the address first; `'unsaid'` plays a server before T-205 (no password_kept in the answer). No password sent: never kept.
   */
  readonly signupPasswordMatches?: boolean | 'unsaid';
}

const DEFAULT_USER: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'you@padelapp.club',
  name: 'Аня Ковалёва',
  locale: 'ru',
  timezone: 'Europe/Moscow',
};

const DEFAULT_BACKUP_CODES: readonly string[] = [
  '7KQ2-91XA',
  'M3PD-0WZE',
  'H8RT-55LC',
  'QY4N-2JBV',
  'D0FS-8KMW',
  'ZP7E-3HQA',
  'L2VC-61TR',
  'B9XN-4GDY',
  'W4KM-82CP',
  'R7JT-39NV',
];

const INITIAL_SESSIONS: readonly AuthSessionDevice[] = [
  {
    id: '22222222-2222-4222-8222-222222222201',
    device: 'Chrome · macOS',
    ip: '185.12.44.10 · Москва',
    user_agent: 'Mozilla/5.0 Chrome/131',
    last_seen_at: '2026-12-02T14:00:00Z',
    current: true,
  },
  {
    id: '22222222-2222-4222-8222-222222222202',
    device: 'Dozor · iPhone 15',
    ip: '185.12.44.10 · Москва · push',
    user_agent: 'Dozor-iOS/1.0',
    last_seen_at: '2026-12-02T13:58:00Z',
    current: false,
  },
  {
    id: '22222222-2222-4222-8222-222222222203',
    device: 'Dozor · Pixel 8',
    ip: '91.108.12.5 · Санкт-Петербург',
    user_agent: 'Dozor-Android/1.0',
    last_seen_at: '2026-12-01T18:20:00Z',
    current: false,
  },
  {
    id: '22222222-2222-4222-8222-222222222204',
    device: 'Firefox · Windows',
    ip: '78.40.19.81 · Казань',
    user_agent: 'Mozilla/5.0 Firefox/132',
    last_seen_at: '2026-11-20T09:15:00Z',
    current: false,
  },
];

const SAMPLE_INVITE: InvitePreview = {
  orgName: 'PadelApp',
  email: 'dima@padelapp.club',
  role: 'engineer',
  envScope: ['production', 'staging'],
  inviterName: 'Аня Ковалёва',
  teams: ['Backend'],
  memberCount: 6,
  serviceCount: 16,
  expiresAt: '2026-12-09T14:00:00Z',
};

/** A wrong second factor as the real client reports it: the ApiError with the response headers (`x-dozor-attempts-left`). */
export class FakeMfaRejected extends ApiError {
  constructor(init: ConstructorParameters<typeof ApiError>[0], attemptsLeft: number | string) {
    super({ ...init, headers: new Headers({ [ATTEMPTS_LEFT_HEADER]: String(attemptsLeft) }) });
  }
}

export interface FakeAuthSource extends AuthSource {
  readonly state: {
    mfaRequired: boolean;
    mfaEnabled: boolean;
    mfaAttemptsLeft: number;
    /** The bodies of the sign-in calls (the password included: a test double, never a real one). */
    readonly logins: LoginPayload[];
    sessions: AuthSessionDevice[];
    readonly calls: string[];
  };
}

export function createFakeAuthSource(options: FakeAuthOptions = {}): FakeAuthSource {
  const validCode = options.validCode ?? '482913';
  const validBackupCode = options.validBackupCode ?? '7KQ2-91XA';
  const validResetToken = options.validResetToken ?? 'demo';
  const validInviteToken = options.validInviteToken ?? 'demo';

  const state: FakeAuthSource['state'] = {
    mfaRequired: options.mfaRequired ?? false,
    mfaEnabled: options.mfaEnabled ?? false,
    mfaAttemptsLeft: 5,
    logins: [],
    sessions: [...INITIAL_SESSIONS],
    calls: [],
  };

  async function pause(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (options.delayMs !== undefined && options.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
    const err = options.failWith?.() ?? null;
    if (err !== null) throw err;
  }

  const source: FakeAuthSource = {
    state,
    async signup(payload, _key, signal) {
      state.calls.push(`signup:${payload.email}`);
      await pause(signal);
    },
    async resendVerification(email, _key, signal) {
      state.calls.push(`resend:${email}`);
      await pause(signal);
    },
    async verifyEmail(payload, _key, signal) {
      state.calls.push(`verifyEmail:${payload.email}`);
      await pause(signal);
      if (payload.code !== validCode) {
        throw new ApiError({ code: 'invalid_code', status: 400, message: 'invalid verification code' });
      }
      const matches = options.signupPasswordMatches ?? true;
      const user = { ...DEFAULT_USER, email: payload.email };
      if (matches === 'unsaid') return { user, passwordKept: null };
      return { user, passwordKept: payload.password !== undefined && matches };
    },
    async login(payload, _key, signal) {
      state.calls.push(`login:${payload.email}`);
      state.logins.push(payload);
      await pause(signal);
      if (state.mfaRequired) {
        return { kind: 'mfa', mfaTicket: 'fake-mfa-ticket' };
      }
      return { kind: 'session', user: { ...DEFAULT_USER, email: payload.email } };
    },
    async submitMfa(payload, _key, signal) {
      state.calls.push('submitMfa');
      await pause(signal);
      if (state.mfaAttemptsLeft <= 0) {
        throw new ApiError({ code: 'account_locked', status: 423, message: 'account locked' });
      }
      const ok = 'code' in payload ? payload.code === validCode : payload.backup_code.trim().toUpperCase() === validBackupCode;
      if (!ok) {
        state.mfaAttemptsLeft -= 1;
        if (state.mfaAttemptsLeft <= 0) {
          throw new ApiError({ code: 'account_locked', status: 423, message: 'account locked' });
        }
        // as the server does: the tries left travel in the response header, the body has no field for them
        throw new FakeMfaRejected({ code: 'invalid_code', status: 400, message: 'invalid code' }, state.mfaAttemptsLeft);
      }
      state.mfaAttemptsLeft = 5;
      return DEFAULT_USER;
    },
    oauthAuthorizeUrl(provider, nextPath) {
      const qs = new URLSearchParams({ code: 'demo-oauth-code', state: 'demo-state' });
      if (nextPath !== undefined && nextPath !== null && nextPath !== '') qs.set('next', nextPath);
      return `/auth/oauth/${encodeURIComponent(provider)}/callback?${qs.toString()}`;
    },
    async oauthCallback(provider, _payload, _key, signal) {
      state.calls.push(`oauth:${provider}`);
      await pause(signal);
      const next = options.oauthNext === undefined ? {} : { next: options.oauthNext };
      if (state.mfaRequired) return { kind: 'mfa', mfaTicket: 'fake-mfa-ticket', ...next };
      return { kind: 'session', user: DEFAULT_USER, ...next };
    },
    async forgotPassword(email, _key, signal) {
      state.calls.push(`forgot:${email}`);
      await pause(signal);
    },
    async resetPassword(payload, _key, signal) {
      state.calls.push('resetPassword');
      await pause(signal);
      if (payload.token !== validResetToken) {
        throw new ApiError({ code: 'token_invalid', status: 400, message: 'invalid reset token' });
      }
    },
    async getInvitePreview(token, signal) {
      state.calls.push(`invitePreview:${token}`);
      await pause(signal);
      if (token !== validInviteToken) {
        throw new ApiError({ code: 'token_invalid', status: 404, message: 'invite not found' });
      }
      return { ...SAMPLE_INVITE, ...options.invitePreview };
    },
    async acceptInvite(token, payload, _key, signal) {
      state.calls.push(`acceptInvite:${token}`);
      await pause(signal);
      if (token !== validInviteToken) {
        throw new ApiError({ code: 'token_invalid', status: 404, message: 'invite not found' });
      }
      return { ...DEFAULT_USER, email: SAMPLE_INVITE.email, name: payload.name ?? null };
    },
    async getMe(signal): Promise<MeProfile> {
      state.calls.push('getMe');
      await pause(signal);
      return {
        ...DEFAULT_USER,
        mfa_enabled: state.mfaEnabled,
        created_at: '2026-10-01T10:00:00Z',
      };
    },
    async setupMfa(_key, signal) {
      state.calls.push('setupMfa');
      await pause(signal);
      return {
        otpauth_url: 'otpauth://totp/Dozor:you@padelapp.club?secret=JBSWY3DPEHPK3PXP&issuer=Dozor',
        secret: 'JBSWY3DPEHPK3PXP',
      };
    },
    async enableMfa(code, _key, signal) {
      state.calls.push('enableMfa');
      await pause(signal);
      if (code !== validCode) {
        throw new ApiError({ code: 'invalid_code', status: 400, message: 'invalid totp code' });
      }
      state.mfaEnabled = true;
      return { backup_codes: [...DEFAULT_BACKUP_CODES] };
    },
    async listSessions(signal) {
      state.calls.push('listSessions');
      await pause(signal);
      return [...state.sessions];
    },
    async revokeSession(sessionId, signal) {
      state.calls.push(`revokeSession:${sessionId}`);
      await pause(signal);
      state.sessions = state.sessions.filter((s) => s.id !== sessionId);
    },
    async logout(_key, signal) {
      state.calls.push('logout');
      await pause(signal);
    },
  };
  return Object.defineProperty(source, 'marker', { value: MARKER, enumerable: false });
}
