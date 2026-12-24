// The services of sign-in, shared by the `auth` and the `me` modules. This module has no controllers, so importing it from both does
// not bind a route twice (collectRoutes of the foundation walks imports); Nest makes it once, so the password hasher, the counters
// and the mailer are one per process. The mailer is the SMTP_MAILER of the mail module (modules/mail, T-251), shared with the public
// module: the core imports that module class, so one transport serves both.
import { Module, type Type } from '@nestjs/common';
import { CLOCK, type Clock, LOGGER, type Logger } from '../../app/index.ts';
import { defineMailModule, SMTP_MAILER, type SmtpTransport } from '../mail/mailer.ts';
import { AttemptStore } from './attempts.ts';
import { BearerAuthenticator, SessionAuthenticator } from './authenticators.ts';
import { DeferredWork } from './deferred.ts';
import { type AuthMailer, createAuthMailer, deliveryOf } from './mail.ts';
import { AuthMailGate, ClientMailWindows } from './mail-gate.ts';
import { type OAuthClient, HttpOAuthClient } from './oauth.ts';
import { createHasher } from './passwords.ts';
import { GatewaySessionEvents, SESSION_EVENTS, type SessionEvents } from './realtime.ts';
import { SessionService } from './sessions.ts';
import type { AuthSettings } from './settings.ts';
import { LoginThrottle, MailCooldown } from './throttle.ts';
import { AUTH_MAIL, AUTH_SETTINGS, DEFERRED_WORK, LOGIN_THROTTLE, MAIL_CLIENT_WINDOW, MAIL_COOLDOWN, MAIL_GATE, OAUTH_CLIENT, PASSWORD_HASHER } from './tokens.ts';

export interface AuthModuleOptions {
  readonly settings: AuthSettings;
  /** Tests pass their own; default: the mailer of `mail`, or a logging stand-in without SMTP_URL. */
  readonly mailer?: AuthMailer;
  /**
   * The mail module whose SMTP_MAILER the default sender uses (auth/module.ts passes processMail of modules/mail/module.ts, the one of the process).
   * Default: a module of its own on `settings.smtp`. Not imported when `mailer` is given.
   */
  readonly mail?: Type<unknown>;
  /** Tests pass their own; default: the HTTP calls to GitHub and Google. */
  readonly oauthClient?: OAuthClient;
  /** Tests pass their own; default: the realtime gateway when it is part of the application (T-056). */
  readonly sessionEvents?: SessionEvents;
}

export function defineAuthCore(options: AuthModuleOptions): Type<unknown> {
  class AuthCoreModule {}
  const sessionEvents = options.sessionEvents === undefined ? { provide: SESSION_EVENTS, useClass: GatewaySessionEvents } : { provide: SESSION_EVENTS, useValue: options.sessionEvents };
  const exported = [
    AUTH_SETTINGS,
    AUTH_MAIL,
    PASSWORD_HASHER,
    OAUTH_CLIENT,
    LOGIN_THROTTLE,
    MAIL_COOLDOWN,
    MAIL_GATE,
    MAIL_CLIENT_WINDOW,
    DEFERRED_WORK,
    SESSION_EVENTS,
    SessionService,
    AttemptStore,
    SessionAuthenticator,
    BearerAuthenticator,
  ];
  const mail = options.mailer === undefined ? [options.mail ?? defineMailModule(options.settings.smtp)] : [];
  Module({
    imports: mail,
    providers: [
      { provide: AUTH_SETTINGS, useValue: options.settings },
      options.mailer === undefined
        ? { provide: AUTH_MAIL, useFactory: (logger: Logger, transport: SmtpTransport | null) => createAuthMailer(transport, logger, options.settings.publicUrl), inject: [LOGGER, SMTP_MAILER] }
        : { provide: AUTH_MAIL, useValue: options.mailer },
      { provide: PASSWORD_HASHER, useFactory: () => createHasher(options.settings) },
      { provide: OAUTH_CLIENT, useValue: options.oauthClient ?? new HttpOAuthClient() },
      { provide: LOGIN_THROTTLE, useValue: new LoginThrottle() },
      { provide: MAIL_COOLDOWN, useValue: new MailCooldown() },
      // T-434: the limits of the mail anybody can make sign-in send (mail-gate.ts), and the work of resend and forgot after the answer.
      {
        provide: MAIL_GATE,
        useFactory: (mailer: AuthMailer, logger: Logger, clock: Clock) => new AuthMailGate(options.settings.mailLimits, deliveryOf(mailer), logger, () => clock().getTime()),
        inject: [AUTH_MAIL, LOGGER, CLOCK],
      },
      { provide: MAIL_CLIENT_WINDOW, useFactory: () => new ClientMailWindows(options.settings.mailLimits) },
      { provide: DEFERRED_WORK, useFactory: (logger: Logger, clock: Clock) => new DeferredWork(logger, () => clock().getTime()), inject: [LOGGER, CLOCK] },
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
