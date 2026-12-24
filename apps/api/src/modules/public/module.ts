// The public status API (T-090): state, components, incidents, badge, RSS, subscriptions with double opt-in, the page of a custom
// domain (T-294). See README.md here.
import { Global, Inject, type MiddlewareConsumer, Module, type NestModule, RequestMethod, type Type } from '@nestjs/common';
import { type ApiModuleDefinition, CLOCK, type Clock, LOGGER, type Logger } from '../../app/index.ts';
import { RateLimiter } from '../../app/rate-limit.ts';
import { authSettingsFromEnv } from '../auth/settings.ts';
import { defineMailModule, SMTP_MAILER, type SmtpTransport } from '../mail/mailer.ts';
import { processMail } from '../mail/module.ts';
import { channelTestMailSlotsFromEnv } from '../mail/shares.ts';
import { PUBLIC_API_PREFIXES, type PublicPrefix, publicSet } from './descriptors.ts';
import { DomainCache } from './domains.ts';
import { edgeMiddleware } from './edge.ts';
import { FEED_PARAMS, PUBLIC_FEED, PublicFeed } from './feed.ts';
import { SmtpSubscriptionMailer, type SubscriptionMailer } from './mail.ts';
import { SnapshotCache } from './pages.ts';
import { DOMAINS, EMAIL_LIMITER, HOST_LIMITER, type HostLimiters, PUBLIC_SETTINGS, publicController, SNAPSHOTS, SUBSCRIBER_CAP, SUBSCRIPTION_MAILER } from './public.controller.ts';
import {
  checkSubscriptionMailLimits,
  type PublicSettings,
  publicSettingsFromEnv,
  SUBSCRIBE_LIMITS,
  type SubscribeLimits,
  SUBSCRIBERS_PER_PAGE,
  subscriberCap,
  SUBSCRIPTION_MAIL_LIMITS,
} from './settings.ts';
import { STATUS_TELEGRAM, StatusTelegram } from './telegram.ts';

export interface PublicModuleOptions {
  readonly settings: PublicSettings;
  /** Tests pass their own; default: the mailer of `mail`, or a stand-in that logs that mail is not configured. */
  readonly mailer?: SubscriptionMailer;
  /**
   * The mail module whose SMTP_MAILER the default sender uses (the module of the process passes processMail of modules/mail, the one
   * the sign-in core imports too: one transport, T-251). Default: a module of its own on `settings.smtp`. Not imported with `mailer`.
   */
  readonly mail?: Type<unknown>;
  readonly limits?: SubscribeLimits;
  readonly prefixes?: readonly PublicPrefix[];
  readonly feed?: PublicFeed;
  /** Subscribers a page holds (default SUBSCRIBERS_PER_PAGE); tests pass a small one. */
  readonly subscribersPerPage?: number;
  /**
   * T-485: PUBLIC_URL of the web app (processBrandOrigin; not STATUS_PUBLIC_URL), the origin of the brand images of the HTML part of the
   * default sender's mail. Absent or null: plain text only.
   */
  readonly brandOrigin?: string | null;
}

const ADDRESS_LIMITER = Symbol('dozor.public.address-limiter');

class UnconfiguredMailer implements SubscriptionMailer {
  constructor(private readonly logger: Logger) {}
  send(): void {
    this.logger.warn('status.subscription_mail_not_configured', {});
  }
}

export function publicModule(options: PublicModuleOptions): Type<unknown> {
  const prefixes = options.prefixes ?? PUBLIC_API_PREFIXES;
  const limits = options.limits ?? SUBSCRIBE_LIMITS;
  const feed = options.feed ?? new PublicFeed(FEED_PARAMS);
  const snapshots = new SnapshotCache(feed.params);
  const cap = subscriberCap(options.subscribersPerPage ?? SUBSCRIBERS_PER_PAGE);
  // T-439: checked when the module is made, with or without SMTP (the sum with sign-in was checked when the settings were read)
  const mailLimits = checkSubscriptionMailLimits(options.settings.mailLimits ?? SUBSCRIPTION_MAIL_LIMITS);

  class PublicModule implements NestModule {
    constructor(
      @Inject(ADDRESS_LIMITER) private readonly addressLimiter: RateLimiter,
      @Inject(CLOCK) private readonly clock: Clock,
    ) {}

    configure(consumer: MiddlewareConsumer): void {
      const edge = edgeMiddleware({ prefixes, addressLimiter: this.addressLimiter, now: this.clock });
      consumer.apply(edge).forRoutes(...prefixes.map((prefix) => ({ path: `${prefix.slice(1)}/{*rest}`, method: RequestMethod.ALL })));
    }
  }
  // T-381: the telegram module's webhook reads the /start of a status subscription through STATUS_TELEGRAM (exported, the module is
  // global for it); without this module that branch is skipped there.
  Global()(PublicModule);
  Module({
    imports: options.mailer === undefined ? [options.mail ?? defineMailModule(options.settings.smtp)] : [],
    controllers: prefixes.map((prefix) => publicController(publicSet(prefix))),
    exports: [STATUS_TELEGRAM],
    providers: [
      { provide: SNAPSHOTS, useValue: snapshots },
      { provide: DOMAINS, useValue: new DomainCache() },
      { provide: PUBLIC_FEED, useValue: feed },
      { provide: PUBLIC_SETTINGS, useValue: options.settings },
      { provide: ADDRESS_LIMITER, useValue: new RateLimiter(limits.address) },
      { provide: EMAIL_LIMITER, useValue: new RateLimiter(limits.email) },
      {
        provide: HOST_LIMITER,
        useValue: {
          perPage: new RateLimiter(limits.webhookHost ?? SUBSCRIBE_LIMITS.webhookHost),
          all: new RateLimiter(limits.webhookHostAll ?? SUBSCRIBE_LIMITS.webhookHostAll),
        } satisfies HostLimiters,
      },
      { provide: STATUS_TELEGRAM, useValue: new StatusTelegram(cap, new RateLimiter(limits.telegramChat ?? SUBSCRIBE_LIMITS.telegramChat)) },
      { provide: SUBSCRIBER_CAP, useValue: cap },
      options.mailer !== undefined
        ? { provide: SUBSCRIPTION_MAILER, useValue: options.mailer }
        : {
            provide: SUBSCRIPTION_MAILER,
            useFactory: (logger: Logger, transport: SmtpTransport | null): SubscriptionMailer =>
              transport === null
                ? new UnconfiguredMailer(logger)
                : new SmtpSubscriptionMailer(transport, logger, { limits: mailLimits, brandOrigin: options.brandOrigin ?? null }),
            inject: [LOGGER, SMTP_MAILER],
          },
    ],
  })(PublicModule);
  return PublicModule;
}

/**
 * The settings of the process: the auth settings of the same environment give SMTP and the mail slots of sign-in, and
 * CHANNEL_TEST_MAIL_SLOTS the share of alerting channel tests, so the share of subscription mail is checked against both at start
 * (T-439 review B1, T-446): the four shares together must fit in the mailer.
 */
export function processPublicSettings(env: Readonly<Record<string, string | undefined>>): PublicSettings {
  const auth = authSettingsFromEnv(env);
  return publicSettingsFromEnv(env, auth.smtp, { ...auth.mailLimits.slots, channelTest: channelTestMailSlotsFromEnv(env) });
}

/**
 * T-485: the origin of the brand images of subscription mail: PUBLIC_URL with the rules of sign-in (auth/settings.ts: an origin, https,
 * http only on a loopback host; anything else refuses the start); null without it.
 */
export function processBrandOrigin(env: Readonly<Record<string, string | undefined>>): string | null {
  return authSettingsFromEnv(env).publicUrl;
}

export const apiModule: ApiModuleDefinition = {
  name: 'public',
  module: publicModule({ settings: processPublicSettings(process.env), mail: processMail, brandOrigin: processBrandOrigin(process.env) }),
};
