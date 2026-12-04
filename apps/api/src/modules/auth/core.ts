// The services of sign-in, shared by the `auth` and the `me` modules. This module has no controllers, so importing it from both does
// not bind a route twice (collectRoutes of the foundation walks imports); Nest makes it once, so the password hasher, the counters
// and the mailer are one per process.
import { Module, type Type } from '@nestjs/common';
import { LOGGER, type Logger } from '../../app/index.ts';
import { AttemptStore } from './attempts.ts';
import { BearerAuthenticator, SessionAuthenticator } from './authenticators.ts';
import { type AuthMailer, createAuthMailer } from './mail.ts';
import { type OAuthClient, HttpOAuthClient } from './oauth.ts';
import { createHasher } from './passwords.ts';
import { GatewaySessionEvents, SESSION_EVENTS, type SessionEvents } from './realtime.ts';
import { SessionService } from './sessions.ts';
import type { AuthSettings } from './settings.ts';
import { LoginThrottle, MailCooldown } from './throttle.ts';
import { AUTH_MAIL, AUTH_SETTINGS, LOGIN_THROTTLE, MAIL_COOLDOWN, OAUTH_CLIENT, PASSWORD_HASHER } from './tokens.ts';

export interface AuthModuleOptions {
  readonly settings: AuthSettings;
  /** Tests pass their own; default: SMTP of the settings, or a logging stand-in without SMTP_URL. */
  readonly mailer?: AuthMailer;
  /** Tests pass their own; default: the HTTP calls to GitHub and Google. */
  readonly oauthClient?: OAuthClient;
  /** Tests pass their own; default: the realtime gateway when it is part of the application (T-056). */
  readonly sessionEvents?: SessionEvents;
}

export function defineAuthCore(options: AuthModuleOptions): Type<unknown> {
  class AuthCoreModule {}
  const sessionEvents = options.sessionEvents === undefined ? { provide: SESSION_EVENTS, useClass: GatewaySessionEvents } : { provide: SESSION_EVENTS, useValue: options.sessionEvents };
  const exported = [AUTH_SETTINGS, AUTH_MAIL, PASSWORD_HASHER, OAUTH_CLIENT, LOGIN_THROTTLE, MAIL_COOLDOWN, SESSION_EVENTS, SessionService, AttemptStore, SessionAuthenticator, BearerAuthenticator];
  Module({
    providers: [
      { provide: AUTH_SETTINGS, useValue: options.settings },
      options.mailer === undefined
        ? { provide: AUTH_MAIL, useFactory: (logger: Logger) => createAuthMailer(options.settings, logger), inject: [LOGGER] }
        : { provide: AUTH_MAIL, useValue: options.mailer },
      { provide: PASSWORD_HASHER, useFactory: () => createHasher(options.settings) },
      { provide: OAUTH_CLIENT, useValue: options.oauthClient ?? new HttpOAuthClient() },
      { provide: LOGIN_THROTTLE, useValue: new LoginThrottle() },
      { provide: MAIL_COOLDOWN, useValue: new MailCooldown() },
      sessionEvents,
      SessionService,
      AttemptStore,
      SessionAuthenticator,
      BearerAuthenticator,
    ],
    exports: exported,
  })(AuthCoreModule);
  return AuthCoreModule;
}
