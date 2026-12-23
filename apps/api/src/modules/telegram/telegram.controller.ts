// The Telegram webhook (callback buttons, /start of a link), the X8 banner and the link of a Telegram account. See README.md here.
import type { Keyring } from '@dozor/crypto/keyring';
import { signTelegramLinkCode } from '@dozor/crypto/hmac';
import { meTelegramLink } from '@dozor/contracts/me';
import { telegramChatProofIssue, telegramChatProofList, telegramProblems, telegramWebhook } from '@dozor/contracts/telegram';
import { Controller, Inject, Optional } from '@nestjs/common';
import { ApiError, Ctx, FoundationError, KEYRING, type RequestContext, Route } from '../../app/index.ts';
import { STATUS_TELEGRAM, type StatusTelegram, startText } from '../public/telegram.ts';
import { tenantOf } from '../services/access.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';
import { pressAck, pressText } from './ack.ts';
import {
  CHAT_PROOF_ISSUED,
  chatProofState,
  chatProofText,
  configRecord,
  confirmChat,
  hasOwnBot,
  issueChatProof,
  readChatProof,
  withChatProof,
} from './chat-proof.ts';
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
    @Optional() @Inject(STATUS_TELEGRAM) private readonly statusTelegram: StatusTelegram | null = null,
  ) {}

  /** The secret header was checked by the middleware of the module (secret.ts) before this runs. */
  @Route(telegramWebhook)
  async webhook(@Ctx() ctx: RequestContext<typeof telegramWebhook>): Promise<unknown> {
    const press = ctx.body.callback_query;
    const message = ctx.body.message;
    const post = message ?? ctx.body.channel_post;
    // other updates (members, edits, migrations, ...): nothing to do, answered 200 so that Telegram does not send them again
    if (press === undefined && post === undefined) return {};
    if (ctx.scopes === null) throw new FoundationError('a public route has request scopes');
    // the gate read the same path; a bot it let through is always readable here
    const bot = botOf(ctx.params.bot);
    if (bot === null) throw new FoundationError('the webhook gate let an unknown bot through');
    if (press === undefined) {
      if (post === undefined) return {};
      // T-372: `/start <code of a channel>` in a group, supergroup or channel of the shared bot confirms that chat (chat-proof.ts)
      // the contract reads any value of a forward field as true (and a malformed is_automatic_forward too)
      const forwarded =
        post.is_automatic_forward === true || [post.forward_origin, post.forward_from, post.forward_from_chat, post.forward_sender_name, post.forward_date].includes(true);
      const proof = await confirmChat(
        { scopes: ctx.scopes, now: ctx.now, botUsername: this.settings.botUsername },
        { bot, text: post.text, fromBot: post.from?.is_bot === true, chatId: post.chat.id, chatType: post.chat.type, chatTitle: post.chat.title, forwarded },
        SHARED_BOT,
      );
      if (proof.result === 'refused') return {};
      if (proof.result !== 'ignored') return { method: 'sendMessage', chat_id: post.chat.id, text: chatProofText(proof, post.from?.language_code) };
      // a channel post never links an account and never subscribes
      if (message === undefined) return {};
      // T-381: `/start <code of a status subscription>` in the private chat of a person confirms that chat as a subscriber of a status
      // page (public/telegram.ts); read before the account link, which would answer that code as invalid. Without the public module
      // (tests of this module) the branch is skipped.
      if (this.statusTelegram !== null) {
        const status = await this.statusTelegram.confirm(
          { scopes: ctx.scopes, now: ctx.now, botUsername: this.settings.botUsername },
          {
            sharedBot: bot === SHARED_BOT,
            text: message.text,
            fromId: message.from?.id ?? null,
            fromBot: message.from?.is_bot === true,
            chatId: message.chat.id,
            chatType: message.chat.type,
            forwarded,
          },
        );
        if (status.result === 'refused') return {};
        if (status.result !== 'ignored') return { method: 'sendMessage', chat_id: message.chat.id, text: startText(status, message.from?.language_code) };
      }
      // T-302: `/start <code>` in a private chat of the shared bot links the sender's Telegram account (link.ts); anything else: nothing
      const linked = await linkTelegram(
        { scopes: ctx.scopes, keyring: this.keyring, now: ctx.now, botUsername: this.settings.botUsername },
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

/** The longest list of channels (contracts: `list(ChatProofState, 500)`, the cap of channels of a company). */
const MAX_PROOF_CHANNELS = 500;

/**
 * The chat of a channel on the shared bot (T-372, chat-proof.ts): the code of a channel, and which chats are confirmed. Company-wide
 * like the channels (T-301): a member limited to some environments is refused by the pipeline (reach `company`) and again here.
 */
@Controller()
export class TelegramChatProofController {
  constructor(@Inject(TELEGRAM_SETTINGS) private readonly settings: TelegramWebhookSettings) {}

  @Route(telegramChatProofIssue)
  async issue(@Ctx() ctx: RequestContext<typeof telegramChatProofIssue>): Promise<unknown> {
    companyWide(ctx);
    const username = this.settings.botUsername;
    // the code arrives on /webhook/shared, which is closed without TELEGRAM_WEBHOOK_SECRET
    if (username === null || this.settings.sharedBotSecret === null) throw new ApiError('unavailable', 'the shared Telegram bot is not configured on this server');
    const tenant = tenantOf(ctx);
    const channelId = ctx.body.channel_id.toLowerCase();
    const [row] = await tenant.query('SELECT type, config FROM notification_channels WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [tenant.orgId, channelId]);
    if (row === undefined) throw new ApiError('not_found', 'no such channel');
    if (row['type'] !== 'telegram') throw new ApiError('validation_failed', 'not a telegram channel', { field: 'body.channel_id' });
    const config = configRecord(row['config']);
    if (config === null) throw new FoundationError('a stored channel config is not an object');
    if (hasOwnBot(config)) throw new ApiError('validation_failed', 'a channel with a bot of its own needs no confirmation', { field: 'body.channel_id' });
    const issued = issueChatProof(tenant.orgId, channelId, ctx.now.getTime());
    // the chat confirmed before keeps working until the new code confirms another one
    const next = withChatProof(config, { pending: issued.pending, confirmed: readChatProof(config).confirmed });
    const updated = await tenant.query('UPDATE notification_channels SET config = $3::jsonb WHERE org_id = $1 AND id = $2 RETURNING id', [tenant.orgId, channelId, JSON.stringify(next)]);
    if (updated.length !== 1) throw new FoundationError('a locked channel was not updated');
    const expiresAt = new Date(issued.pending.expiresAtMs).toISOString();
    // never the code, never its hash
    await ctx.audit.record({ action: CHAT_PROOF_ISSUED, objectType: 'notification_channel', objectId: channelId, after: { chat_proof_expires_at: expiresAt } });
    const code = issued.code.expose();
    return { code, start_command: `/start@${username} ${code}`, url: `https://t.me/${username}?startgroup=${code}`, expires_at: expiresAt };
  }

  @Route(telegramChatProofList)
  async list(@Ctx() ctx: RequestContext<typeof telegramChatProofList>): Promise<unknown> {
    companyWide(ctx);
    const tenant = tenantOf(ctx);
    const rows = await tenant.query(
      `SELECT id, config FROM notification_channels WHERE org_id = $1 AND type = 'telegram' ORDER BY id LIMIT ${MAX_PROOF_CHANNELS}`,
      [tenant.orgId],
    );
    const nowMs = ctx.now.getTime();
    return { items: rows.filter((row) => !hasOwnBot(row['config'])).map((row) => chatProofState(String(row['id']), row['config'], nowMs)) };
  }
}

function companyWide(ctx: RequestContext): void {
  if (ctx.member === null) throw new ApiError('forbidden', 'not a member of the company');
  if (ctx.member.envScope !== null) throw new ApiError('env_scope_denied', 'not allowed with access limited to some environments');
}
