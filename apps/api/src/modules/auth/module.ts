// Sign-in (T-030): sign-up, email code, login, second factor, password reset, refresh tokens, logout, pairing of the mobile app,
// GitHub and Google, and the two authenticators of people (session cookie, bearer access token). See README.md here.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Inject, Injectable, type MiddlewareConsumer, Module, type NestMiddleware, type NestModule, RequestMethod, type Type } from '@nestjs/common';
import { type ApiModuleDefinition, LOGGER, type Logger, mapError, sendError } from '../../app/index.ts';
import { processMail } from '../mail/module.ts';
import { AuthController } from './auth.controller.ts';
import { BearerAuthenticator, SessionAuthenticator } from './authenticators.ts';
import { type AuthModuleOptions, defineAuthCore } from './core.ts';
import { type OAuthClient, readAuthorizeRequest, startOAuth } from './oauth.ts';
import { authSettingsFromEnv, type AuthSettings } from './settings.ts';
import { AUTH_SETTINGS, OAUTH_CLIENT } from './tokens.ts';

/** `GET /api/v1/auth/oauth/{provider}?next=`: a 302 to the provider with a fresh state cookie (oauth.ts). */
@Injectable()
export class OAuthStartMiddleware implements NestMiddleware {
  constructor(
    @Inject(AUTH_SETTINGS) private readonly settings: AuthSettings,
    @Inject(OAUTH_CLIENT) private readonly client: OAuthClient,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  use(request: IncomingMessage, response: ServerResponse, next: () => void): void {
    try {
      const asked = readAuthorizeRequest(request);
      if (asked === null) {
        next();
        return;
      }
      const location = startOAuth(this.settings, this.client, asked.provider, asked.next, response);
      response.statusCode = 302;
      response.setHeader('location', location);
      response.setHeader('cache-control', 'no-store');
      response.setHeader('referrer-policy', 'no-referrer');
      response.end();
    } catch (error) {
      const mapped = mapError(error);
      if (mapped.logged) this.logger.error('auth.oauth_start_failed', error);
      sendError(response, mapped);
    }
  }
}

export function defineAuthModule(core: Type<unknown>): Type<unknown> {
  class AuthModule implements NestModule {
    configure(consumer: MiddlewareConsumer): void {
      consumer.apply(OAuthStartMiddleware).forRoutes({ path: 'api/v1/auth/oauth/:provider', method: RequestMethod.GET });
    }
  }
  Module({ imports: [core], controllers: [AuthController], providers: [OAuthStartMiddleware], exports: [core] })(AuthModule);
  return AuthModule;
}

/** The modules of one application: tests build their own with other settings, a mailer and an OAuth client. */
export function defineAuthModules(options: AuthModuleOptions): { readonly core: Type<unknown>; readonly auth: ApiModuleDefinition } {
  const core = defineAuthCore(options);
  return { core, auth: { name: 'auth', module: defineAuthModule(core), authenticators: [SessionAuthenticator, BearerAuthenticator] } };
}

// The mailer of the process (modules/mail): the same module class as the public module imports, so one SMTP transport (T-251).
const defaults = defineAuthModules({ settings: authSettingsFromEnv(process.env), mail: processMail });

/** The services of the process, also used by the `me` module. */
export const authCore = defaults.core;
export const apiModule: ApiModuleDefinition = defaults.auth;
