// Telegram (T-053): the webhook of the bot (callback buttons «Беру») and the X8 banner of chats that refuse messages. See README.md.
// The webhook's secret header is checked by a middleware before the pipeline (secret.ts); the settings come from the environment
// (settings.ts, PROVISIONAL Q-24). Without TELEGRAM_WEBHOOK_SECRET the webhook answers 401 to everything.
import { Inject, type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { webhookGate } from './secret.ts';
import { TELEGRAM_SETTINGS, type TelegramWebhookSettings, telegramSettingsFromEnv } from './settings.ts';
import { TelegramWebhookController } from './telegram.controller.ts';

/** The module with the given settings (tests pass their own); `apiModule` reads the environment. */
export function telegramModule(settings: () => TelegramWebhookSettings = () => telegramSettingsFromEnv(process.env)): ApiModuleDefinition {
  @Module({
    // TelegramProblemsController (GET /telegram/problems, X8) is registered by T-300 together with the table it reads
    // (telegram_chat_problems); before that table exists the route could only answer 500.
    controllers: [TelegramWebhookController],
    providers: [{ provide: TELEGRAM_SETTINGS, useFactory: settings }],
  })
  class TelegramModule implements NestModule {
    constructor(@Inject(TELEGRAM_SETTINGS) private readonly settings: TelegramWebhookSettings) {}

    configure(consumer: MiddlewareConsumer): void {
      consumer.apply(webhookGate(this.settings.webhookSecret)).forRoutes(TelegramWebhookController);
    }
  }
  return { name: 'telegram', module: TelegramModule };
}

export const apiModule: ApiModuleDefinition = telegramModule();
