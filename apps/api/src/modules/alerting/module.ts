// Alerting (T-061, API.md "Дежурства, правила, уведомления"): notification channels and their test, the routes matrix, message
// templates, personal notification rules, alert rules and the digest settings (tables of T-310, README.md).
import { Module, type Provider, type Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { authSettingsFromEnv } from '../auth/settings.ts';
import { subscriptionMailLimitsFromEnv } from '../public/settings.ts';
import { channelTestMailSlotsFromEnv } from '../mail/shares.ts';
import { type ChannelTester, ProductionChannelTester } from './channel-test.ts';
import { ChannelsController } from './channels.controller.ts';
import { DocumentsController } from './documents.controller.ts';
import { RulesController } from './rules.controller.ts';
import { sqlSettingsStore } from './settings-store.ts';
import { type TelegramBots, telegramBotsFromEnv } from './telegram.ts';
import { ALERTING_STORE, CHANNEL_TESTER, SETTINGS_STORE, TELEGRAM_BOTS } from './tokens.ts';
import { KEYRING, LOGGER } from '../../app/index.ts';
import { SMTP_MAILER, type SmtpTransport } from '../mail/mailer.ts';
import { processMail } from '../mail/module.ts';
import type { Keyring } from '@dozor/crypto/keyring';
import type { Logger } from '../../app/index.ts';
import { sqlAlertingStore } from './store.ts';

export interface AlertingParts {
  /** A tester, or a factory of one on the SMTP mailer of `mail` (the running API: ProductionChannelTester, which mails email tests, T-333). */
  readonly tester: ChannelTester | ((mail: SmtpTransport | null) => ChannelTester);
  /** A registrar, or a factory of one on the keyring of the API (the running API: telegramBotsFromEnv, T-301 keyring-derived secrets). */
  readonly telegram: TelegramBots | ((keyring: Keyring) => TelegramBots);
  /**
   * The mail module whose SMTP_MAILER a tester factory gets: the process passes processMail of modules/mail (one transport for the
   * process, T-251). Absent: the factory gets null (no mail). Not imported for a tester given as is.
   */
  readonly mail?: Type<unknown>;
}

/** The provider of CHANNEL_TESTER for `parts`. */
function testerProvider(parts: AlertingParts): Provider {
  const tester = parts.tester;
  if (typeof tester !== 'function') return { provide: CHANNEL_TESTER, useValue: tester };
  if (parts.mail === undefined) return { provide: CHANNEL_TESTER, useFactory: () => tester(null) };
  return { provide: CHANNEL_TESTER, useFactory: (mail: SmtpTransport | null) => tester(mail), inject: [SMTP_MAILER] };
}

/** The provider of TELEGRAM_BOTS for `parts`. */
function telegramProvider(parts: AlertingParts): Provider {
  const telegram = parts.telegram;
  if (typeof telegram !== 'function') return { provide: TELEGRAM_BOTS, useValue: telegram };
  return { provide: TELEGRAM_BOTS, useFactory: (keyring: Keyring) => telegram(keyring), inject: [KEYRING] };
}

/** The Nest module with a given tester and Telegram registrar: the running API uses the real ones, tests their own. */
export function alertingModule(parts: AlertingParts): Type<unknown> {
  @Module({
    imports: typeof parts.tester === 'function' && parts.mail !== undefined ? [parts.mail] : [],
    controllers: [ChannelsController, DocumentsController, RulesController],
    providers: [
      { provide: ALERTING_STORE, useFactory: (keyring: Keyring, logger: Logger) => sqlAlertingStore(keyring, logger), inject: [KEYRING, LOGGER] },
      { provide: SETTINGS_STORE, useValue: sqlSettingsStore() },
      testerProvider(parts),
      telegramProvider(parts),
    ],
  })
  class AlertingModule {}
  return AlertingModule;
}

/**
 * T-446: CHANNEL_TEST_MAIL_SLOTS of the process, checked with the other shares of the one mailer (STATUS_MAIL_SLOTS and the sign-in
 * slots of the same environment, mail/shares.ts checkProcessMailerShares): a sum over the mailer refuses to start here, whether or not the
 * public module (which runs the same check) is loaded. Throws a message that names the variables, never a value.
 */
export function processChannelTestMailSlots(env: Readonly<Record<string, string | undefined>>): number {
  const slots = channelTestMailSlotsFromEnv(env);
  subscriptionMailLimitsFromEnv(env, { ...authSettingsFromEnv(env).mailLimits.slots, channelTest: slots });
  return slots;
}

const testMailSlots = processChannelTestMailSlots(process.env);

export const apiModule: ApiModuleDefinition = {
  name: 'alerting',
  // the tester is made when the module is: NODE_ENV=production without CLOUD_PROBE_DENY_CIDRS still refuses to start (channel-test.ts)
  module: alertingModule({
    tester: (mail) => new ProductionChannelTester({}, { transport: mail, slots: testMailSlots }),
    telegram: (keyring) => telegramBotsFromEnv(process.env, keyring),
    mail: processMail,
  }),
};
