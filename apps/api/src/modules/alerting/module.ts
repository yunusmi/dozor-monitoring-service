// Alerting (T-061, API.md "Дежурства, правила, уведомления"): notification channels and their test, the routes matrix, message
// templates and personal notification rules; alert rules and the digest (README.md: their tables are not migrated yet). See README.md.
import { Module, type Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { type ChannelTester, ProductionChannelTester } from './channel-test.ts';
import { ChannelsController } from './channels.controller.ts';
import { DocumentsController } from './documents.controller.ts';
import { pendingTelegramBots, type TelegramBots } from './telegram.ts';
import { ALERTING_STORE, CHANNEL_TESTER, TELEGRAM_BOTS } from './tokens.ts';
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
    controllers: [ChannelsController, DocumentsController],
    providers: [
      { provide: ALERTING_STORE, useFactory: (keyring: Keyring, logger: Logger) => sqlAlertingStore(keyring, logger), inject: [KEYRING, LOGGER] },
      { provide: CHANNEL_TESTER, useValue: parts.tester },
      { provide: TELEGRAM_BOTS, useValue: parts.telegram },
    ],
  })
  class AlertingModule {}
  return AlertingModule;
}

export const apiModule: ApiModuleDefinition = { name: 'alerting', module: alertingModule({ tester: new ProductionChannelTester(), telegram: pendingTelegramBots }) };
