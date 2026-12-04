// Shared by tokens.integration.ts and audit.integration.ts (never imported by the API): the real modules of T-150 on the database
// of a slot, a header session authenticator for people, a probe endpoint that API tokens can call, and a movable clock.
import 'reflect-metadata';
import { Controller, Injectable, type INestApplication, Module } from '@nestjs/common';
import { API_TOKEN_SCOPES, defineEndpoint, NONE, OrgRef, userOrToken } from '@dozor/contracts/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { z } from 'zod';
import { KEY } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import { type ApiDatabase, type AuthRequest, type Authenticator, Ctx, type Principal, type RequestContext, Route } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as audit } from '../audit/module.ts';
import { currentRights, loadTokenAccess } from './access.ts';
import { apiModule as tokens } from './module.ts';

export const TEST_USER_HEADER = 'x-test-user';

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers[TEST_USER_HEADER];
    if (typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' });
  }
}

/** A change any API token scope may call: answers what the guard was given and what the transaction of the request reads. */
export const probe = defineEndpoint({
  ...NONE,
  id: 'it150.probe',
  method: 'POST',
  path: '/api/v1/orgs/{org}/it150/probe',
  auth: userOrToken(...API_TOKEN_SCOPES),
  minRole: 'engineer',
  idempotent: false,
  params: z.strictObject({ org: OrgRef }),
  response: z.object({
    kind: z.string(),
    scopes: z.array(z.string()),
    env_scope: z.array(z.string()).nullable(),
    in_transaction: z.array(z.string()).nullable(),
  }),
  summary: 'probe',
});

@Controller()
class ProbeController {
  @Route(probe, { action: 'deploys.mark' })
  async probe(@Ctx() ctx: RequestContext<typeof probe>): Promise<unknown> {
    const principal = ctx.principal;
    let fresh: string[] | null = null;
    if (principal.kind === 'token' && ctx.tenant !== null) {
      fresh = [...currentRights(await loadTokenAccess(ctx.tenant, principal, 'share')).scopes].sort();
    }
    await ctx.audit.record({ objectType: 'probe', after: { ok: true } });
    return {
      kind: principal.kind,
      scopes: principal.kind === 'token' ? [...principal.scopes].sort() : [],
      env_scope: principal.kind === 'token' && principal.envScope !== null ? [...principal.envScope] : null,
      in_transaction: fresh,
    };
  }
}

@Module({ controllers: [ProbeController], providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class ProbeModule {}

export interface TestApi {
  readonly app: INestApplication;
  readonly base: string;
  /** Moves the clock of the API. */
  advance(ms: number): void;
  now(): Date;
}

export async function startModulesApi(database: ApiDatabase): Promise<TestApi> {
  let offset = 0;
  const clock = (): Date => new Date(Date.now() + offset);
  const app = await createApi({
    database,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    clock,
    modules: [tokens, audit, { name: 'probe', module: ProbeModule, authenticators: [HeaderAuthenticator] }],
  });
  await app.listen(0, '127.0.0.1');
  return {
    app,
    base: (await app.getUrl()).replace('[::1]', '127.0.0.1'),
    advance: (ms) => {
      offset += ms;
    },
    now: clock,
  };
}

export interface Answer {
  readonly status: number;
  readonly type: string;
  readonly text: string;
  readonly bytes: Buffer;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string } };
}

export interface CallOptions {
  readonly method?: string;
  readonly body?: unknown;
  readonly key?: string;
  /** A user id for the session header. */
  readonly user?: string;
  /** A raw Authorization header. */
  readonly authorization?: string;
}

export async function call(api: TestApi, path: string, options: CallOptions = {}): Promise<Answer> {
  const headers: Record<string, string> = {};
  if (options.user !== undefined) headers[TEST_USER_HEADER] = options.user;
  if (options.authorization !== undefined) headers['authorization'] = options.authorization;
  if (options.key !== undefined) headers['idempotency-key'] = options.key;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${api.base}${path}`, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const type = response.headers.get('content-type') ?? '';
  const text = type.startsWith('application/zip') ? '' : bytes.toString('utf8');
  let body: Answer['body'] = {};
  if (type.startsWith('application/json') && text !== '') body = JSON.parse(text) as Answer['body'];
  return { status: response.status, type, text, bytes, body };
}
