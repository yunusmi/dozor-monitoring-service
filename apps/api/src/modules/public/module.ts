// The public status API (T-090): state, components, incidents, badge, RSS, subscriptions with double opt-in, the page of a custom
// domain (T-294). See README.md here.
import { Inject, type MiddlewareConsumer, Module, type NestModule, RequestMethod, type Type } from '@nestjs/common';
import { type ApiDatabase, type ApiModuleDefinition, CLOCK, type Clock, DATABASE, LOGGER, type Logger } from '../../app/index.ts';
import { CALLER_MAX_IN_FLIGHT, InFlightLimiter, RateLimiter } from '../../app/rate-limit.ts';
import { authSettingsFromEnv } from '../auth/settings.ts';
import { PUBLIC_API_PREFIXES, type PublicPrefix, publicSet } from './descriptors.ts';
import { DomainCache } from './domains.ts';
import { edgeMiddleware } from './edge.ts';
import { FEED_PARAMS, PUBLIC_FEED, PublicFeed } from './feed.ts';
import { SmtpSubscriptionMailer, type SubscriptionMailer } from './mail.ts';
import { SnapshotCache } from './pages.ts';
import { DOMAINS, EMAIL_LIMITER, PUBLIC_SETTINGS, publicController, SNAPSHOTS, SUBSCRIPTION_MAILER } from './public.controller.ts';
import { type PublicSettings, publicSettingsFromEnv, SUBSCRIBE_LIMITS, type SubscribeLimits } from './settings.ts';

export interface PublicModuleOptions {
  readonly settings: PublicSettings;
  /** Tests pass their own; default: SMTP of the settings, or a stand-in that logs that mail is not configured. */
  readonly mailer?: SubscriptionMailer;
  readonly limits?: SubscribeLimits;
  readonly prefixes?: readonly PublicPrefix[];
  readonly feed?: PublicFeed;
  /** RSS reads of one anonymous address at once (default: the foundation's CALLER_MAX_IN_FLIGHT). */
  readonly rssInFlight?: number;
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
  const inFlight = new InFlightLimiter(options.rssInFlight ?? CALLER_MAX_IN_FLIGHT);
  const smtp = options.settings.smtp;

  class PublicModule implements NestModule {
    constructor(
      @Inject(ADDRESS_LIMITER) private readonly addressLimiter: RateLimiter,
      @Inject(DATABASE) private readonly database: ApiDatabase,
      @Inject(CLOCK) private readonly clock: Clock,
      @Inject(LOGGER) private readonly logger: Logger,
    ) {}

    configure(consumer: MiddlewareConsumer): void {
      const edge = edgeMiddleware({
        prefixes,
        addressLimiter: this.addressLimiter,
        inFlight,
        snapshots,
        params: feed.params,
        database: this.database,
        now: this.clock,
        logger: this.logger,
        publicUrl: options.settings.publicUrl,
      });
      consumer.apply(edge).forRoutes(...prefixes.map((prefix) => ({ path: `${prefix.slice(1)}/{*rest}`, method: RequestMethod.ALL })));
    }
  }
  Module({
    controllers: prefixes.map((prefix) => publicController(publicSet(prefix))),
    providers: [
      { provide: SNAPSHOTS, useValue: snapshots },
      { provide: DOMAINS, useValue: new DomainCache() },
      { provide: PUBLIC_FEED, useValue: feed },
      { provide: PUBLIC_SETTINGS, useValue: options.settings },
      { provide: ADDRESS_LIMITER, useValue: new RateLimiter(limits.address) },
      { provide: EMAIL_LIMITER, useValue: new RateLimiter(limits.email) },
      options.mailer !== undefined
        ? { provide: SUBSCRIPTION_MAILER, useValue: options.mailer }
        : {
            provide: SUBSCRIPTION_MAILER,
            useFactory: (logger: Logger): SubscriptionMailer => (smtp === null ? new UnconfiguredMailer(logger) : new SmtpSubscriptionMailer(smtp, logger)),
            inject: [LOGGER],
          },
    ],
  })(PublicModule);
  return PublicModule;
}

export const apiModule: ApiModuleDefinition = {
  name: 'public',
  module: publicModule({ settings: publicSettingsFromEnv(process.env, authSettingsFromEnv(process.env).smtp) }),
};
