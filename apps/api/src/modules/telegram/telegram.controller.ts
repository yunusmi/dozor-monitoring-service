// The Telegram webhook (callback buttons) and the X8 banner. See README.md here.
import type { Keyring } from '@dozor/crypto/keyring';
import { telegramProblems, telegramWebhook } from '@dozor/contracts/telegram';
import { Controller, Inject } from '@nestjs/common';
import { ApiError, Ctx, FoundationError, KEYRING, type RequestContext, Route } from '../../app/index.ts';
import { tenantOf } from '../services/access.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';
import { pressAck, pressText } from './ack.ts';
import { readProblems } from './problems.ts';
import { botOf } from './secret.ts';
import { TELEGRAM_SETTINGS, type TelegramWebhookSettings } from './settings.ts';

@Controller()
export class TelegramWebhookController {
  constructor(
    @Inject(TELEGRAM_SETTINGS) private readonly settings: TelegramWebhookSettings,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(REALTIME) private readonly realtime: Realtime,
  ) {}

  /** The secret header was checked by the middleware of the module (secret.ts) before this runs. */
  @Route(telegramWebhook)
  async webhook(@Ctx() ctx: RequestContext<typeof telegramWebhook>): Promise<unknown> {
    const press = ctx.body.callback_query;
    // other updates (messages, members): nothing to do, answered 200 so that Telegram does not send them again
    if (press === undefined) return {};
    if (ctx.scopes === null) throw new FoundationError('a public route has request scopes');
    // the gate read the same path; a bot it let through is always readable here
    const bot = botOf(ctx.params.bot);
    if (bot === null) throw new FoundationError('the webhook gate let an unknown bot through');
    const result = await pressAck(
      { scopes: ctx.scopes, keyring: this.keyring, legacyKeys: this.settings.legacyCallbackKeys, now: ctx.now, realtime: this.realtime, hook: ctx },
      {
        bot,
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
  /**
   * Company-wide, like GET /channels and /channels/delivery-stats (T-301, T-303 review): channel names and queues are not on the Q-51
   * point 3 list of company-wide reads for a member limited to some environments. The action `view` (reach `company`) already makes the
   * pipeline refuse such a member with env_scope_denied; the handler says it again, so a later change of the action cannot widen it.
   */
  @Route(telegramProblems)
  async problems(@Ctx() ctx: RequestContext<typeof telegramProblems>): Promise<unknown> {
    if (ctx.member === null) throw new ApiError('forbidden', 'not a member of the company');
    if (ctx.member.envScope !== null) throw new ApiError('env_scope_denied', 'not allowed with access limited to some environments');
    const tenant = tenantOf(ctx);
    return { items: await readProblems(tenant.query, tenant.orgId, ctx.now.getTime()) };
  }
}
