// Alerting (T-061, API.md "Дежурства, правила, уведомления"): notification channels and their test, the routes matrix, message
// templates, personal notification rules, alert rules and the digest settings (tables of T-310, README.md).
import { Module, type Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { type ChannelTester, ProductionChannelTester } from './channel-test.ts';
import { ChannelsController } from './channels.controller.ts';
import { DocumentsController } from './documents.controller.ts';
import { RulesController } from './rules.controller.ts';
import { sqlSettingsStore } from './settings-store.ts';
import { type TelegramBots, telegramBotsFromEnv } from './telegram.ts';
import { ALERTING_STORE, CHANNEL_TESTER, SETTINGS_STORE, TELEGRAM_BOTS } from './tokens.ts';
import { KEYRING, LOGGER } from '../../app/index.ts';
import type { Keyring } from '@dozor/crypto/keyring';
import type { Logger } from '../../app/index.ts';
import { sqlAlertingStore } from './store.ts';

export interface AlertingParts {
  readonly tester: ChannelTester;
  readonly telegram: TelegramBots;
}

/** The Nest module with a given tester and Telegram registrar: the running API uses the real ones, tests their own. */
export function alertingModule(parts: AlertingParts): Type<unknown> {
  @Module({
    controllers: [ChannelsController, DocumentsController, RulesController],
    providers: [
      { provide: ALERTING_STORE, useFactory: (keyring: Keyring, logger: Logger) => sqlAlertingStore(keyring, logger), inject: [KEYRING, LOGGER] },
      { provide: SETTINGS_STORE, useValue: sqlSettingsStore() },
      { provide: CHANNEL_TESTER, useValue: parts.tester },
      { provide: TELEGRAM_BOTS, useValue: parts.telegram },
    ],
  })
  class AlertingModule {}
  return AlertingModule;
}

export const apiModule: ApiModuleDefinition = { name: 'alerting', module: alertingModule({ tester: new ProductionChannelTester(), telegram: telegramBotsFromEnv(process.env) }) };
