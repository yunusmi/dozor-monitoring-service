// Alerting (T-061, API.md "Дежурства, правила, уведомления"): notification channels and their test, the routes matrix, message
// templates, personal notification rules, alert rules and the digest settings (tables of T-310, README.md).
import { Module, type Provider, type Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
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
  readonly telegram: TelegramBots;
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

/** The Nest module with a given tester and Telegram registrar: the running API uses the real ones, tests their own. */
export function alertingModule(parts: AlertingParts): Type<unknown> {
  @Module({
    imports: typeof parts.tester === 'function' && parts.mail !== undefined ? [parts.mail] : [],
    controllers: [ChannelsController, DocumentsController, RulesController],
    providers: [
      { provide: ALERTING_STORE, useFactory: (keyring: Keyring, logger: Logger) => sqlAlertingStore(keyring, logger), inject: [KEYRING, LOGGER] },
      { provide: SETTINGS_STORE, useValue: sqlSettingsStore() },
      testerProvider(parts),
      { provide: TELEGRAM_BOTS, useValue: parts.telegram },
    ],
  })
  class AlertingModule {}
  return AlertingModule;
}

export const apiModule: ApiModuleDefinition = {
  name: 'alerting',
  // the tester is made when the module is: NODE_ENV=production without CLOUD_PROBE_DENY_CIDRS still refuses to start (channel-test.ts)
  module: alertingModule({ tester: (mail) => new ProductionChannelTester({}, { transport: mail }), telegram: telegramBotsFromEnv(process.env), mail: processMail }),
};
