// The Telegram webhook (callback buttons) and the X8 banner. See README.md here.
import { Controller, Inject } from '@nestjs/common';
import { Ctx, FoundationError, type RequestContext, Route } from '../../app/index.ts';
import { tenantOf } from '../services/access.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';
import { pressAck, pressText } from './ack.ts';
import { telegramProblems, telegramWebhook } from './descriptors.ts';
import { readProblems } from './problems.ts';
import { TELEGRAM_SETTINGS, type TelegramWebhookSettings } from './settings.ts';

@Controller()
export class TelegramWebhookController {
  constructor(
    @Inject(TELEGRAM_SETTINGS) private readonly settings: TelegramWebhookSettings,
    @Inject(REALTIME) private readonly realtime: Realtime,
  ) {}

  /** The secret header was checked by the middleware of the module (secret.ts) before this runs. */
  @Route(telegramWebhook)
  async webhook(@Ctx() ctx: RequestContext<typeof telegramWebhook>): Promise<unknown> {
    const press = ctx.body.callback_query;
    // other updates (messages, members): nothing to do, answered 200 so that Telegram does not send them again
    if (press === undefined) return {};
    if (ctx.scopes === null) throw new FoundationError('a public route has request scopes');
    const result = await pressAck(
      { scopes: ctx.scopes, keys: this.settings.callbackKeys, now: ctx.now, audit: ctx.audit, realtime: this.realtime, hook: ctx },
      {
        data: press.data,
        fromId: press.from.id,
        fromBot: press.from.is_bot === true,
        chatId: press.message?.chat.id ?? null,
        chatType: press.message?.chat.type ?? null,
      },
    );
    return { method: 'answerCallbackQuery', callback_query_id: press.id, text: pressText(result, press.from.language_code), show_alert: result !== 'acked' };
  }
}

@Controller()
export class TelegramProblemsController {
  @Route(telegramProblems)
  async problems(@Ctx() ctx: RequestContext<typeof telegramProblems>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    return { items: await readProblems(tenant.query, tenant.orgId, ctx.now.getTime()) };
  }
}
