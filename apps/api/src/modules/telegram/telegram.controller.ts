// The Telegram webhook (callback buttons, /start of a link), the X8 banner and the link of a Telegram account. See README.md here.
import type { Keyring } from '@dozor/crypto/keyring';
import { signTelegramLinkCode } from '@dozor/crypto/hmac';
import { meTelegramLink } from '@dozor/contracts/me';
import { telegramProblems, telegramWebhook } from '@dozor/contracts/telegram';
import { Controller, Inject } from '@nestjs/common';
import { ApiError, Ctx, FoundationError, KEYRING, type RequestContext, Route } from '../../app/index.ts';
import { tenantOf } from '../services/access.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';
import { pressAck, pressText } from './ack.ts';
import { LINK_ISSUED, LINK_OBJECT, linkTelegram, linkText, TELEGRAM_LINK_TTL_MS } from './link.ts';
import { readProblems } from './problems.ts';
import { botOf, SHARED_BOT } from './secret.ts';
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
    const message = ctx.body.message;
    // other updates (members, edits, ...): nothing to do, answered 200 so that Telegram does not send them again
    if (press === undefined && message === undefined) return {};
    if (ctx.scopes === null) throw new FoundationError('a public route has request scopes');
    // the gate read the same path; a bot it let through is always readable here
    const bot = botOf(ctx.params.bot);
    if (bot === null) throw new FoundationError('the webhook gate let an unknown bot through');
    if (press === undefined) {
      if (message === undefined) return {};
      // T-302: `/start <code>` in a private chat of the shared bot links the sender's Telegram account (link.ts); anything else: nothing
      const linked = await linkTelegram(
        { scopes: ctx.scopes, keyring: this.keyring, now: ctx.now },
        {
          bot,
          text: message.text,
          fromId: message.from?.id ?? null,
          fromBot: message.from?.is_bot === true,
          chatId: message.chat.id,
          chatType: message.chat.type,
        },
        SHARED_BOT,
      );
      if (linked.result === 'ignored') return {};
      return { method: 'sendMessage', chat_id: message.chat.id, text: linkText(linked, message.from?.language_code) };
    }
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

/**
 * The link of a Telegram account (T-302, link.ts): `https://t.me/<TELEGRAM_BOT_USERNAME>?start=<code>`, issued only while the shared
 * bot's webhook is open (TELEGRAM_WEBHOOK_SECRET), because its `/start` arrives there. The issue is the person's newest link: any older
 * one stops working. Audited in account_audit_log (the ledger of link.ts); the code is a bearer credential and never audited or logged.
 */
@Controller()
export class TelegramLinkController {
  constructor(
    @Inject(TELEGRAM_SETTINGS) private readonly settings: TelegramWebhookSettings,
    @Inject(KEYRING) private readonly keyring: Keyring,
  ) {}

  @Route(meTelegramLink, { action: null })
  async link(@Ctx() ctx: RequestContext<typeof meTelegramLink>): Promise<unknown> {
    const scope = ctx.account;
    if (scope === null || ctx.principal.kind !== 'user') throw new ApiError('internal', 'an account route runs in the scope of the account');
    const username = this.settings.botUsername;
    if (username === null || this.settings.sharedBotSecret === null) throw new ApiError('unavailable', 'linking a Telegram account is not configured on this server');
    const issued = signTelegramLinkCode(this.keyring, { userId: scope.userId, nowMs: ctx.now.getTime(), ttlMs: TELEGRAM_LINK_TTL_MS });
    const expiresAt = new Date(issued.expiresAtMs);
    await ctx.audit.record({ action: LINK_ISSUED, objectType: LINK_OBJECT, objectId: issued.linkId, after: { expires_at: expiresAt } });
    return { url: `https://t.me/${username}?start=${issued.code.expose()}`, expires_at: expiresAt.toISOString() };
  }
}
