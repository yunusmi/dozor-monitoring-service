// Telegram (T-053, T-300, T-301, T-302): the webhook of the bot (callback buttons «Беру», /start of a link), the X8 banner of chats that
// refuse messages and the link of a Telegram account. See
// README.md. The webhook's secret header is checked by a middleware before the pipeline (secret.ts): the shared bot's against
// TELEGRAM_WEBHOOK_SECRET (settings.ts, PROVISIONAL Q-24; unset: 401), a company bot's against the keyring of the API.
import type { Keyring } from '@dozor/crypto/keyring';
import { Inject, type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { type ApiModuleDefinition, KEYRING } from '../../app/index.ts';
import { webhookGate } from './secret.ts';
import { TELEGRAM_SETTINGS, type TelegramWebhookSettings, telegramSettingsFromEnv } from './settings.ts';
import { TelegramChatProofController, TelegramLinkController, TelegramProblemsController, TelegramWebhookController } from './telegram.controller.ts';

/** The module with the given settings (tests pass their own); `apiModule` reads the environment. */
export function telegramModule(settings: () => TelegramWebhookSettings = () => telegramSettingsFromEnv(process.env)): ApiModuleDefinition {
  @Module({
    // TelegramProblemsController (GET /telegram/problems, X8) reads telegram_chat_problems (migration 0004-05, T-300): deploy the
    // migration before this API. The webhook gate below covers the webhook controller only; the banner route goes through the usual pipeline.
    // TelegramLinkController (POST /me/telegram/link, T-302) is an account route of the usual pipeline, like the banner.
    // TelegramChatProofController (POST/GET /telegram/chat-proofs, T-372): company routes of the usual pipeline; the code they issue is
    // read by the webhook controller (chat-proof.ts).
    controllers: [TelegramWebhookController, TelegramProblemsController, TelegramLinkController, TelegramChatProofController],
    providers: [{ provide: TELEGRAM_SETTINGS, useFactory: settings }],
  })
  class TelegramModule implements NestModule {
    constructor(
      @Inject(TELEGRAM_SETTINGS) private readonly settings: TelegramWebhookSettings,
      @Inject(KEYRING) private readonly keyring: Keyring,
    ) {}

    configure(consumer: MiddlewareConsumer): void {
      consumer.apply(webhookGate({ sharedBotSecret: this.settings.sharedBotSecret, keyring: this.keyring })).forRoutes(TelegramWebhookController);
    }
  }
  return { name: 'telegram', module: TelegramModule };
}

export const apiModule: ApiModuleDefinition = telegramModule();
