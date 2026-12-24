// Building and starting the API. `createApi` takes everything as arguments (tests pass their own modules, clock and limits);
// `startFromEnvironment` reads DATABASE_URL and ENCRYPTION_KEY, discovers the modules, checks the database and listens.
import type { IncomingMessage, Server } from 'node:http';
import {
  type ArgumentsHost,
  type CallHandler,
  Catch,
  type DynamicModule,
  type ExceptionFilter,
  type ExecutionContext,
  Inject,
  type INestApplication,
  type InjectionToken,
  type LoggerService,
  Module,
  type NestInterceptor,
  type Type,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import { finalize, type Observable } from 'rxjs';
import type { Keyring } from '@dozor/crypto/keyring';
import { createAppDatabase, createOperatorDatabase } from '@dozor/database/client';
import { defineCoreModels } from '@dozor/database/models/core';
import { defineOperatorModels } from '@dozor/database/models/operator';
import { defineOpsModels } from '@dozor/database/models/ops';
import { AuthGuard, callerKey, type RequestLimiters } from './auth.ts';
import { type ApiConfig, ConfigError, loadConfig } from './config.ts';
import { ErrorFilter, sendError } from './error-filter.ts';
import { ApiError, clientErrorBeforeRouting, FoundationError, mapError } from './errors.ts';
import { createLogger, type Logger } from './logger.ts';
import { type ApiModuleDefinition, discoverModules, ModuleDiscoveryError } from './modules.ts';
import type { OperatorApiDatabase } from './operator.ts';
import { RequestPipeline } from './pipeline.ts';
import { ProbeSlots } from './probe-steps.ts';
import {
  ADDRESS_LIMIT,
  type AddressedRequest,
  addressKey,
  anonymousInFlightKey,
  CALLER_LIMIT,
  CALLER_MAX_IN_FLIGHT,
  ForwardedHeaderWarning,
  InFlightLimiter,
  type InFlightLimits,
  MACHINE_MAX_IN_FLIGHT,
  type RateLimit,
  RateLimiter,
  requestAddress,
} from './rate-limit.ts';
import { stateOf } from './request-state.ts';
import { checkRoutes, type RouteDefinition, routesOfModule } from './route.ts';
import {
  AMQP_URL,
  type ApiDatabase,
  type ApiModels,
  AUTHENTICATORS,
  CLOCK,
  type Clock,
  DATABASE,
  IN_FLIGHT,
  KEYRING,
  LIMITERS,
  LOGGER,
  OPERATOR_DATABASE,
  PROBE_SLOTS,
} from './tokens.ts';

/**
 * The models of the API process: the core area and the ops area (T-023), one set of classes per Sequelize instance. Before T-152 the
 * process defined the core area only, so every module that reads an ops model (deploys, maintenance) answered 500.
 */
export function defineApiModels(sequelize: Parameters<typeof defineCoreModels>[0]): ApiModels {
  return { ...defineCoreModels(sequelize), ...defineOpsModels(sequelize) };
}

export interface ApiDependencies {
  readonly database: ApiDatabase;
  readonly keyring: Keyring;
  readonly logger: Logger;
  readonly clock?: Clock;
  readonly modules: readonly ApiModuleDefinition[];
  /**
   * Limits of this process. `inFlight`: requests of one person, API token or anonymous address at once (CALLER_MAX_IN_FLIGHT);
   * `machineInFlight`: of one agent or heartbeat URL (MACHINE_MAX_IN_FLIGHT).
   */
  readonly limits?: { readonly address: RateLimit; readonly caller: RateLimit; readonly inFlight?: number; readonly machineInFlight?: number };
  /**
   * Proxies (addresses, CIDR blocks) whose X-Forwarded-For gives the client address of the address limit (TRUSTED_PROXIES). Empty or
   * absent: the address of the socket, whatever the request says.
   */
  readonly trustedProxies?: readonly string[];
  /** The broker (AMQP_URL of config.ts), given to the modules as the AMQP_URL token. Absent or null: none, one API process. */
  readonly amqpUrl?: string | null;
  /** The slots of the probes outside the transaction (probe-steps.ts); tests pass their own to look at them. One per process. */
  readonly probes?: ProbeSlots;
  /**
   * The operator database (DATABASE_OPERATOR_URL, role dozor_operator) of the operator API (T-198). Absent or null: the operator routes
   * answer `unavailable`. Given to the guard and the pipeline only (the root module), never to a module.
   */
  readonly operatorDatabase?: OperatorApiDatabase | null;
}

/** Nest's own messages: errors and warnings through the redacting logger, the rest (route lists) dropped. */
function nestLogger(logger: Logger): LoggerService {
  return {
    log: () => undefined,
    debug: () => undefined,
    verbose: () => undefined,
    warn: (message: unknown) => logger.warn('nest.warning', { message: String(message) }),
    error: (message: unknown) => logger.error('nest.error', new Error(String(message))),
  };
}

const CONTROLLERS_KEY = 'controllers';
const IMPORTS_KEY = 'imports';

/** The module classes of a definition: the module and what it imports, recursively (dynamic modules by their `module`). */
function moduleTree(root: Type<unknown>): Type<unknown>[] {
  const seen = new Set<Type<unknown>>();
  const visit = (item: unknown): void => {
    const type: unknown = typeof item === 'function' ? item : typeof item === 'object' && item !== null ? Reflect.get(item, 'module') : undefined;
    if (typeof type !== 'function' || seen.has(type as Type<unknown>)) return;
    seen.add(type as Type<unknown>);
    const imports: unknown = Reflect.getMetadata(IMPORTS_KEY, type);
    const dynamicImports: unknown = typeof item === 'object' && item !== null ? Reflect.get(item, 'imports') : undefined;
    const listed: readonly unknown[] = [...(Array.isArray(imports) ? (imports as unknown[]) : []), ...(Array.isArray(dynamicImports) ? (dynamicImports as unknown[]) : [])];
    for (const next of listed) visit(next);
  };
  visit(root);
  return [...seen];
}

/** Every route of the modules, checked together (actions against descriptors, fieldRoles, no endpoint twice). */
export function collectRoutes(modules: readonly ApiModuleDefinition[]): RouteDefinition[] {
  const names = new Set<string>();
  const routes: RouteDefinition[] = [];
  for (const definition of modules) {
    if (names.has(definition.name)) throw new ModuleDiscoveryError(`module ${definition.name} twice`);
    names.add(definition.name);
    for (const type of moduleTree(definition.module)) {
      if (Reflect.getMetadata(CONTROLLERS_KEY, type) !== undefined) routes.push(...routesOfModule(type));
    }
  }
  checkRoutes(routes);
  return routes;
}

/**
 * The cap on requests of one caller running at once. Runs after the guard (the caller is known, its rate limit counted) and before the
 * pipeline reads the body or takes a database connection; the slot is released when the pipeline has finished (also after an error or
 * a client that went away), not when the connection closes, so an aborted request still counts while the server works on it.
 */
export class InFlightGate implements NestInterceptor {
  /**
   * `callers`: a person, an API token, an anonymous caller by its address (`anon:` and the key of the address limit). `machines`: an
   * agent, a heartbeat URL (path token), a bucket of its own with a larger cap (rate-limit.ts, MACHINE_MAX_IN_FLIGHT).
   */
  constructor(
    private readonly callers: InFlightLimiter,
    private readonly machines: InFlightLimiter,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest<AddressedRequest>();
    const principal = stateOf(request).principal;
    if (principal === undefined) throw new FoundationError('the guard did not run');
    const machine = principal.kind === 'agent' || principal.kind === 'path_token';
    const key = callerKey(principal) ?? anonymousInFlightKey(requestAddress(request));
    const release = (machine ? this.machines : this.callers).acquire(key);
    try {
      return next.handle().pipe(finalize(release));
    } catch (error) {
      release();
      throw error;
    }
  }
}

/**
 * The error filter of the API. Before routing (no route chosen yet: errors of Express itself) a 4xx `status` of an error is the client's
 * fault; after it, only an ApiError or a Nest exception is, never a bare status (http-errors included, also with `expose`): an upstream
 * 401 a handler let through is a fault of the server (logged, 500), never `unauthenticated` (errors.ts, `mapError`).
 */
@Catch()
export class ApiErrorFilter implements ExceptionFilter {
  readonly #inner: ErrorFilter;

  constructor(@Inject(LOGGER) logger: Logger) {
    this.#inner = new ErrorFilter(logger);
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const routed = stateOf(host.switchToHttp().getRequest<object>()).route !== undefined;
    this.#inner.catch(routed ? exception : (clientErrorBeforeRouting(exception) ?? exception), host);
  }
}

class FoundationModule {}
class ApiRootModule {}
Module({})(FoundationModule);
Module({})(ApiRootModule);

export function createLimiters(limits: ApiDependencies['limits']): RequestLimiters {
  return { address: new RateLimiter(limits?.address ?? ADDRESS_LIMIT), caller: new RateLimiter(limits?.caller ?? CALLER_LIMIT) };
}

/** The in-flight caps of the process (CALLER_MAX_IN_FLIGHT, MACHINE_MAX_IN_FLIGHT unless `limits` says otherwise). */
export function createInFlight(limits: ApiDependencies['limits']): InFlightLimits {
  return {
    callers: new InFlightLimiter(limits?.inFlight ?? CALLER_MAX_IN_FLIGHT),
    machines: new InFlightLimiter(limits?.machineInFlight ?? MACHINE_MAX_IN_FLIGHT),
  };
}

/**
 * The root module: the global foundation module and every module. The foundation provides and exports to every module DATABASE,
 * KEYRING, LOGGER, CLOCK, LIMITERS, IN_FLIGHT, PROBE_SLOTS and AUTHENTICATORS (the Authenticator providers that the modules export and
 * list in `authenticators`; to collect them it imports exactly those modules). The in-flight gate takes IN_FLIGHT from the foundation,
 * so it and every module share the one pair of caps of the process (T-281).
 */
export function createRootModule(
  deps: ApiDependencies,
  limiters: RequestLimiters = createLimiters(deps.limits),
  inFlight: InFlightLimits = createInFlight(deps.limits),
): DynamicModule {
  const clock: Clock = deps.clock ?? (() => new Date());
  const withAuthenticators = deps.modules.filter((m) => (m.authenticators ?? []).length > 0);
  const authenticatorTokens: InjectionToken[] = withAuthenticators.flatMap((m) => [...(m.authenticators ?? [])]);
  const foundation: DynamicModule = {
    module: FoundationModule,
    global: true,
    imports: withAuthenticators.map((m) => m.module),
    providers: [
      { provide: DATABASE, useValue: deps.database },
      { provide: KEYRING, useValue: deps.keyring },
      { provide: LOGGER, useValue: deps.logger },
      { provide: CLOCK, useValue: clock },
      { provide: LIMITERS, useValue: limiters },
      { provide: IN_FLIGHT, useValue: inFlight },
      { provide: PROBE_SLOTS, useValue: deps.probes ?? new ProbeSlots() },
      { provide: AMQP_URL, useValue: deps.amqpUrl ?? null },
      { provide: AUTHENTICATORS, useFactory: (...found: unknown[]) => found, inject: authenticatorTokens },
    ],
    exports: [DATABASE, KEYRING, LOGGER, CLOCK, LIMITERS, IN_FLIGHT, AUTHENTICATORS, PROBE_SLOTS, AMQP_URL],
  };
  return {
    module: ApiRootModule,
    imports: [foundation, ...deps.modules.map((m) => m.module)],
    providers: [
      // Not in the global foundation: only the guard and the pipeline of this module see the operator database (T-198).
      { provide: OPERATOR_DATABASE, useValue: deps.operatorDatabase ?? null },
      { provide: APP_GUARD, useClass: AuthGuard },
      // In this order: the in-flight cap wraps the pipeline, so a refused request never reads its body or takes a connection.
      { provide: APP_INTERCEPTOR, useFactory: (caps: InFlightLimits) => new InFlightGate(caps.callers, caps.machines), inject: [IN_FLIGHT] },
      { provide: APP_INTERCEPTOR, useClass: RequestPipeline },
      { provide: APP_FILTER, useClass: ApiErrorFilter },
    ],
  };
}

/** The Nest application, initialised, not listening. Throws on a wrong route or module before anything is served. */
export async function createApi(deps: ApiDependencies): Promise<INestApplication> {
  collectRoutes(deps.modules);
  const limiters = createLimiters(deps.limits);
  const root = createRootModule(deps, limiters);
  const adapter = new ExpressAdapter();
  const express = adapter.getInstance<{ disable(name: string): void; set(name: string, value: unknown): void }>();
  express.disable('x-powered-by');
  express.set('etag', false);
  // The pipeline parses the query itself, with a bound on the number of parameters.
  express.set('query parser', false);
  // X-Forwarded-For only from the listed proxies (never `true`: any client could then choose its own address and rate-limit bucket).
  const proxies = deps.trustedProxies ?? [];
  express.set('trust proxy', proxies.length === 0 ? false : [...proxies]);
  // Without TRUSTED_PROXIES a forwarded header says the API apparently runs behind a proxy: warned once (rate-limit.ts), never read.
  const forwarded = new ForwardedHeaderWarning(proxies, () => deps.logger.warn('api.forwarded_header_untrusted', { hint: 'set TRUSTED_PROXIES' }));
  const app = await NestFactory.create(root, adapter, { bodyParser: false, logger: nestLogger(deps.logger), abortOnError: false });
  const clock = deps.clock ?? (() => new Date());
  // The address limit runs before anything of the request is read or authenticated.
  // Every answer, also errors and 429: no MIME sniffing, no use of an answer by another origin.
  // The address is the one Express gives (`request.ip`): the socket's, or with TRUSTED_PROXIES the nearest one not of a listed proxy.
  app.use((request: AddressedRequest & Pick<IncomingMessage, 'headers'>, response: Parameters<typeof sendError>[0], next: () => void) => {
    forwarded.observe(request.headers);
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('cross-origin-resource-policy', 'same-origin');
    const retryAfter = limiters.address.hit(addressKey(requestAddress(request)), clock().getTime());
    if (retryAfter === null) {
      next();
      return;
    }
    sendError(response, mapError(new ApiError('rate_limited', 'too many requests, try again later', { headers: { 'retry-after': String(retryAfter) } })));
  });
  // WebSocket gateways of the modules (T-056) run on the ws adapter, on the HTTP server of the API. It must be set before init:
  // without it Nest would load socket.io, which is not a dependency, and the start would fail. Upgrades do not pass the Express
  // middleware above: a gateway applies the address limit itself (`addressKey`, LIMITERS).
  app.useWebSocketAdapter(new WsAdapter(app));
  await app.init();
  return app;
}

/** Slow clients cannot hold a connection: whole request 30 s, headers 20 s. */
export function boundServer(server: Server): void {
  server.requestTimeout = 30_000;
  server.headersTimeout = 20_000;
  server.keepAliveTimeout = 5_000;
}

export interface StartOptions {
  /** `src/modules` of the source tree. A missing directory fails; undefined (no directory known) fails too. The bundle of
   *  build/bundle.mjs passes a placeholder and replaces discoverModules with its generated list (README, "Bundle"). */
  readonly modulesDir: string | undefined;
  readonly logger?: Logger;
}

export interface RunningApi {
  readonly app: INestApplication;
  readonly config: ApiConfig;
  readonly url: string;
  close(): Promise<void>;
}

/** A SHA-256 no credential has (all zero): the start-up probe of the operator database finds no operator with it. */
const PROBE_DIGEST = new Uint8Array(32);

/** The process of the API: DATABASE_URL and ENCRYPTION_KEY are all it needs (DATABASE_OPERATOR_URL for the operator API). */
export async function startFromEnvironment(env: Readonly<Record<string, string | undefined>>, options: StartOptions): Promise<RunningApi> {
  const logger = options.logger ?? createLogger();
  const config = loadConfig(env);
  if (options.modulesDir === undefined) {
    throw new ConfigError('the modules directory is not known; run the source tree, or the bundle made by build/bundle.mjs');
  }
  const modules = await discoverModules(options.modulesDir);
  const database = createAppDatabase(config.database, defineApiModels);
  let operatorDatabase: OperatorApiDatabase | null = null;
  const closeAll = async (): Promise<void> => {
    await database.close();
    await operatorDatabase?.close();
  };
  try {
    // Connection, role and settings are checked once before anything is served.
    await database.lookup('public', 'startup-probe', async ({ query }) => query('SELECT 1 AS ok'));
    if (config.operatorDatabase !== null) {
      operatorDatabase = createOperatorDatabase(config.operatorDatabase, defineOperatorModels);
      // The same for the operator database: a URL that is set and does not work (another role, a wrong password) stops the start.
      await operatorDatabase.lookup(PROBE_DIGEST, async ({ query }) => query('SELECT 1 AS ok'));
    }
    // HOST of this machine only and no TRUSTED_PROXIES: a local proxy in front, every client in its address bucket (README.md).
    if (config.proxyHint !== null) logger.warn('api.proxy_untrusted', { reason: config.proxyHint, hint: 'set TRUSTED_PROXIES' });
    const app = await createApi({
      database,
      keyring: config.keyring,
      logger,
      modules,
      limits: config.limits,
      trustedProxies: config.trustedProxies,
      amqpUrl: config.amqpUrl,
      operatorDatabase,
    });
    await app.listen(config.port, config.host);
    boundServer(app.getHttpServer() as Server);
    const url = await app.getUrl();
    logger.info('api.started', { modules: modules.map((m) => m.name), port: config.port, operatorApi: operatorDatabase !== null });
    return {
      app,
      config,
      url,
      async close() {
        await app.close();
        await closeAll();
      },
    };
  } catch (error) {
    await closeAll();
    throw error;
  }
}
