// Notification channels (G4, API.md): list, create, change, delete, test, test of every channel, delivery counters. Company-wide
// objects: viewing is `view` and changing is `integrations.manage` (admin, Q-54 provisional), both of reach `company`, so a member
// limited to some environments is refused by the foundation before a handler runs. Every route is for a signed-in person (USER auth of
// the contract).
import { Controller, Inject } from '@nestjs/common';
import { channelsCreate, channelsDelete, channelsDeliveryStats, channelsList, channelsTest, channelsTestAll, channelsUpdate } from '@dozor/contracts/channels';
import type { Secret as Hidden } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { ApiError, Ctx, callerOf, detached, LOGGER, type Logger, PROBE_SLOTS, type ProbeSlots, type RequestContext, Route } from '../../app/index.ts';
import {
  type ChannelTester,
  renderTestPreview,
  memberSignInAddresses,
  queuePushTest,
  TEST_CAPS,
  TEST_ERRORS,
  type TestRequest,
  type TestResult,
} from './channel-test.ts';
import { assertSecretsUsable, channelAnswer, channelAudit, MAX_CHANNELS, revealsUrls, secretRefsOf, testPlace } from './channels.ts';
import {
  CHANNEL_DELETE,
  clearTelegramProblemOnChange,
  DELIVERY_STATS,
  deleteChannelRow,
  deliveryStatsAnswer,
  lockChannelToDelete,
  MAX_NAMED_POLICIES,
  policiesNaming,
  policiesRefusal,
  readDeliveryCounts,
  routedEvents,
  routesRefusal,
} from './channels-store.ts';
import { type ChannelProbe, runChannelTests, TEST_ALL, TEST_ALL_CAPS, testAllAnswer } from './channels-test-all.ts';
import { callerLocale, templateAnswer } from './templates.ts';
import { tenantOf } from './access.ts';
import { carryChatProof, chatConfirmed } from '../telegram/chat-proof.ts';
import type { AlertingStore, ChannelRecord, ReferencedSecret, Tenant } from './store.ts';
import { type TelegramBots, telegramChatOf } from './telegram.ts';
import { ALERTING_STORE, CHANNEL_TESTER, TELEGRAM_BOTS } from './tokens.ts';

/** Whether the caller may manage channels and so reads webhook URLs whole (channels.ts revealsUrls). A token never does. */
const mayManage = (ctx: RequestContext): boolean => revealsUrls(ctx.member);
const notFound = (): ApiError => new ApiError('not_found', 'no such channel');
/** The config as stored: the parsed contract value without undefined members. */
const plain = (config: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(config ?? {})) as Record<string, unknown>;
/** How long the registration of a company bot's webhook after a create may take. */
const REGISTER_TIMEOUT_MS = 10_000;
/** The person who asks for a test (the channel routes take a person only, USER auth): the owner of the phones a push test goes to. */
const userOf = (ctx: RequestContext): string | null => (ctx.principal.kind === 'user' ? ctx.principal.userId : null);
const fixed =
  (result: TestResult): ((signal: AbortSignal) => Promise<TestResult>) =>
  () =>
    Promise.resolve(result);

@Controller()
export class ChannelsController {
  constructor(
    @Inject(ALERTING_STORE) private readonly store: AlertingStore,
    @Inject(CHANNEL_TESTER) private readonly tester: ChannelTester,
    @Inject(TELEGRAM_BOTS) private readonly telegram: TelegramBots,
    @Inject(PROBE_SLOTS) private readonly slots: ProbeSlots,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  @Route(channelsList)
  async list(@Ctx() ctx: RequestContext<typeof channelsList>): Promise<unknown> {
    const t = tenantOf(ctx);
    const reveal = mayManage(ctx);
    return (await this.store.listChannels(t, MAX_CHANNELS)).map((row) => channelAnswer(row, reveal));
  }

  @Route(channelsCreate)
  async create(@Ctx() ctx: RequestContext<typeof channelsCreate>): Promise<unknown> {
    const t = tenantOf(ctx);
    const body = ctx.body;
    const config = plain(body.config);
    await this.store.lockCompany(t);
    if ((await this.store.countChannels(t)) >= MAX_CHANNELS) throw new ApiError('limit_reached', `a company has at most ${MAX_CHANNELS} channels`);
    const secrets = await assertSecretsUsable(this.store, t, config);
    const id = uuidv7(ctx.now.getTime());
    const row = await this.store.insertChannel(t, id, body.type, { name: body.name, config, enabled: body.enabled });
    await ctx.audit.record({ objectType: 'notification_channel', objectId: id, after: channelAudit(row) });
    await this.#registerBotAfterCommit(ctx, t, row, secrets);
    return channelAnswer(row, mayManage(ctx));
  }

  @Route(channelsUpdate)
  async update(@Ctx() ctx: RequestContext<typeof channelsUpdate>): Promise<unknown> {
    const t = tenantOf(ctx);
    const body = ctx.body;
    const before = await this.store.findChannel(t, ctx.params.id, 'no_key_update');
    if (before === null) throw notFound();
    if (before.type !== body.type) throw new ApiError('validation_failed', 'the type of a channel cannot change', { field: 'body.type' });
    // A config that is sent replaces the stored one whole; the proof of the chat of a shared-bot channel (T-372, server-owned) is carried
    // over, the confirmed chat only while the chat id stays (chat-proof.ts carryChatProof): moving the chat needs a new code.
    const config = body.config === undefined ? plain(before.config) : before.type === 'telegram' ? carryChatProof(before.config, plain(body.config)) : plain(body.config);
    // A config that is sent is checked again, also when its references did not change: a secret may have been rotated since.
    const secrets = body.config === undefined ? new Map<string, ReferencedSecret>() : await assertSecretsUsable(this.store, t, config);
    const row = await this.store.updateChannel(t, before.id, { name: body.name ?? before.name, config, enabled: body.enabled ?? before.enabled });
    await clearTelegramProblemOnChange(t, before, row);
    await ctx.audit.record({ objectType: 'notification_channel', objectId: before.id, before: channelAudit(before), after: channelAudit(row) });
    if (body.config !== undefined) await this.#registerBotAfterCommit(ctx, t, row, secrets);
    return channelAnswer(row, mayManage(ctx));
  }

  /**
   * T-345. Locks: the company row FOR NO KEY UPDATE (writers of routes and new channels wait), the channel FOR UPDATE (it is deleted),
   * the policies FOR SHARE (channels-store.ts policiesNaming). A channel an escalation policy names is refused (CHANNEL_DELETE.policies,
   * INTERIM); its routes go with it (foreign key ON DELETE CASCADE) and the audit entry keeps their events. Pending deliveries to it are
   * cancelled by the notifier, which no longer finds the channel.
   */
  @Route(channelsDelete)
  async remove(@Ctx() ctx: RequestContext<typeof channelsDelete>): Promise<undefined> {
    const t = tenantOf(ctx);
    await this.store.lockCompany(t);
    const row = await lockChannelToDelete(t, ctx.params.id);
    if (row === null) throw notFound();
    const policies = await policiesNaming(t, row.id, MAX_NAMED_POLICIES);
    if (policies.total > 0 && CHANNEL_DELETE.policies === 'refuse') {
      throw new ApiError('conflict', policiesRefusal(policies.named, policies.total), { field: 'escalation_policies' });
    }
    const events = await routedEvents(t, row.id);
    if (events.length > 0 && CHANNEL_DELETE.routes === 'refuse') throw new ApiError('conflict', routesRefusal(events), { field: 'routes' });
    await deleteChannelRow(t, row.id);
    await ctx.audit.record({ objectType: 'notification_channel', objectId: row.id, before: { ...channelAudit(row), routes: events } });
    return undefined;
  }

  /** T-345: the counters of the G3 delivery card, from the outbox, one bounded statement (channels-store.ts). */
  @Route(channelsDeliveryStats)
  async deliveryStats(@Ctx() ctx: RequestContext<typeof channelsDeliveryStats>): Promise<unknown> {
    const t = tenantOf(ctx);
    const read = await readDeliveryCounts(t, DELIVERY_STATS.windowHours, DELIVERY_STATS.scanRows);
    const channels = await this.store.listChannels(t, MAX_CHANNELS);
    return deliveryStatsAnswer(read, channels.map((c) => c.id), DELIVERY_STATS.windowHours);
  }

  /**
   * Step 1 reads the channel and the value it signs or sends with, and writes the outbox row of a push test (T-333, queuePushTest); step
   * 2 sends with no transaction held (app/probe-steps.ts). Nothing else is written: not audited by the contract, settle `none`.
   */
  @Route(channelsTest)
  async test(@Ctx() ctx: RequestContext<typeof channelsTest>): Promise<unknown> {
    const t = tenantOf(ctx);
    const row = await this.store.findChannel(t, ctx.params.id, 'none');
    if (row === null) throw notFound();
    const { event } = ctx.query;
    if (event !== undefined && row.type !== 'email') throw new ApiError('validation_failed', 'only email tests take an event', { field: 'query.event' });
    this.slots.check(TEST_CAPS, t.orgId, callerOf(ctx.principal));
    const refs = secretRefsOf(plain(row.config));
    const secrets = refs.length === 0 ? new Map<string, ReferencedSecret>() : await this.store.lockSecrets(t, refs.map((r) => r.name));
    const probe = await this.#probeOf(t, row, secrets, userOf(ctx), event);
    if (probe === null) throw notFound();
    return detached<TestResult>({
      caps: TEST_CAPS,
      probe,
      settle: { kind: 'none', run: (end) => (end.kind === 'done' ? end.value : { ok: false, error: TEST_ERRORS.timedOut }) },
    });
  }

  /**
   * T-345, the G3 header button: the test of every enabled channel (channels-test-all.ts). Step 1 reads the first TEST_ALL.maxChannels
   * enabled channels and locks every secret they name at once; step 2 runs the tests in ONE slot of the single test's kind.
   */
  @Route(channelsTestAll)
  async testAll(@Ctx() ctx: RequestContext<typeof channelsTestAll>): Promise<unknown> {
    const t = tenantOf(ctx);
    this.slots.check(TEST_ALL_CAPS, t.orgId, callerOf(ctx.principal));
    const enabled = (await this.store.listChannels(t, MAX_CHANNELS)).filter((row) => row.enabled);
    const chosen = enabled.slice(0, TEST_ALL.maxChannels);
    const notTested = enabled.length - chosen.length;
    if (chosen.length === 0) return testAllAnswer([], notTested);
    const names = chosen.flatMap((row) => secretRefsOf(plain(row.config)).map((r) => r.name));
    const secrets = names.length === 0 ? new Map<string, ReferencedSecret>() : await this.store.lockSecrets(t, names);
    const probes: ChannelProbe[] = [];
    const userId = userOf(ctx);
    for (const row of chosen) {
      // null: a push channel gone between the list and its lock (deleted meanwhile): not tested
      const run = (await this.#probeOf(t, row, secrets, userId)) ?? fixed({ ok: false, error: TEST_ERRORS.unsupported });
      probes.push({ channelId: row.id, run });
    }
    const { orgId } = t;
    const onFault = (channelId: string, errorClass: string): void => this.logger.warn('alerting.channel_test_failed', { orgId, channelId, errorClass });
    return detached({
      caps: TEST_ALL_CAPS,
      probe: (signal) => runChannelTests(probes, signal, { concurrency: TEST_ALL.concurrency, deadlineMs: TEST_ALL.deadlineMs, onFault }),
      settle: {
        kind: 'none',
        run: (end) =>
          testAllAnswer(end.kind === 'done' ? end.value : probes.map((p) => ({ channel_id: p.channelId, ok: false, error: TEST_ERRORS.timedOut })), notTested),
      },
    });
  }

  /**
   * The test of one channel, built in step 1 (inside the transaction: the values of its secrets, the member addresses of an email
   * channel are read here, the outbox row of a push test is written here) and run in step 2. `secrets` holds the secrets its config
   * names, already locked FOR SHARE. `userId`: the caller (a push test goes to their phones). null: a push channel that is gone.
   * What a test may reach (T-333): a company bot only the chat of its channel (the shared bot never, T-372), an email only the verified
   * sign-in email of a member, a push only the caller's own devices.
   */
  async #probeOf(
    t: Tenant,
    row: ChannelRecord,
    secrets: ReadonlyMap<string, ReferencedSecret>,
    userId: string | null,
    event?: RequestContext<typeof channelsTest>['query']['event'],
  ): Promise<((signal: AbortSignal) => Promise<TestResult>) | null> {
    const config = plain(row.config);
    const refs = secretRefsOf(config);
    const valueOf = async (field: 'hmac_secret' | 'bot_token'): Promise<Hidden<string> | null | 'unusable'> => {
      const ref = refs.find((r) => r.field === field);
      if (ref === undefined) return null;
      const secret = secrets.get(ref.name);
      const place = secret === undefined ? undefined : testPlace(secret);
      if (secret === undefined || place === undefined) return 'unusable';
      return (await this.store.readSecretValues(t, secret.id, [place])).get(place) ?? 'unusable';
    };
    switch (row.type) {
      case 'webhook': {
        const secret = await valueOf('hmac_secret');
        const url = config['url'];
        if (secret === 'unusable' || typeof url !== 'string') return fixed({ ok: false, error: TEST_ERRORS.secret });
        const request: TestRequest = { type: 'webhook', url, secret };
        return (signal) => this.tester.test(request, signal);
      }
      case 'telegram': {
        const token = await valueOf('bot_token');
        if (token === 'unusable') return fixed({ ok: false, error: TEST_ERRORS.secret });
        // The shared bot (T-372, Q-114): the API holds no token of it, so it sends no test; the answer says whether the chat of the channel
        // is confirmed (the worker writes alerts only to a confirmed chat, telegram/chat-proof.ts).
        if (token === null) return fixed({ ok: false, error: chatConfirmed(config) ? TEST_ERRORS.sharedBot : TEST_ERRORS.chatUnconfirmed });
        const chat = telegramChatOf(config);
        if (chat === null) return fixed({ ok: false, error: TEST_ERRORS.chatMalformed });
        // A company bot: its webhook is registered again on every test (T-053), by the tester after the cooldown of the channel, then
        // the test message itself (a test after the T-301 deploy also moves a T-053 webhook to its keyring secret). Without a registrar
        // (no https PUBLIC_URL) the message is still sent.
        const register = this.telegram.enabled ? (signal: AbortSignal) => this.telegram.register(row.id, token, signal) : null;
        const request: TestRequest = { type: 'telegram', channelId: row.id, bot: { token, chat }, register };
        return (signal) => this.tester.test(request, signal);
      }
      case 'email': {
        const plan = await memberSignInAddresses(t, config);
        if (plan === null) return fixed({ ok: false, error: TEST_ERRORS.emailNoMember });
        // Read the same template as templates.get before the tenant transaction ends. The detached probe only gets safe HTML.
        let preview: string | undefined;
        if (event !== undefined) {
          const stored = await this.store.findTemplate(t, event, 'email');
          const locale = stored !== null || userId === null ? 'ru' : await callerLocale(t, userId);
          const rendered = renderTestPreview(templateAnswer(event, 'email', stored, locale).body);
          if (rendered === null) throw new ApiError('validation_failed', 'no usable email template for this event', { field: 'query.event' });
          preview = rendered;
        }
        const request: TestRequest = { type: 'email', channelId: row.id, to: plan.to, skipped: plan.skipped, ...(preview === undefined ? {} : { preview }) };
        return (signal) => this.tester.test(request, signal);
      }
      case 'push': {
        if (userId === null) return fixed({ ok: false, error: TEST_ERRORS.unsupported });
        const queued = await queuePushTest(t, row.id, userId);
        return queued === null ? null : fixed(queued);
      }
      default:
        return fixed({ ok: false, error: TEST_ERRORS.unsupported });
    }
  }

  /**
   * A company bot (INTERIM Q-11) gets its webhook registered after the COMMIT of its create or config change (telegram.ts). The token
   * is read in the transaction; the call itself never runs inside it. Nothing when the registrar is not configured (`enabled` false).
   */
  async #registerBotAfterCommit(ctx: RequestContext, t: Tenant, row: ChannelRecord, secrets: ReadonlyMap<string, ReferencedSecret>): Promise<void> {
    if (row.type !== 'telegram' || !this.telegram.enabled) return;
    const ref = secretRefsOf(row.config).find((r) => r.field === 'bot_token');
    const secret = ref === undefined ? undefined : secrets.get(ref.name);
    const place = secret === undefined ? undefined : testPlace(secret);
    if (secret === undefined || place === undefined) return;
    const token = (await this.store.readSecretValues(t, secret.id, [place])).get(place) ?? null;
    if (token === null) return;
    const { orgId } = t;
    const channelId = row.id;
    ctx.afterCommit(async () => {
      const result = await this.telegram.register(channelId, token, AbortSignal.timeout(REGISTER_TIMEOUT_MS));
      if (!result.ok) this.logger.warn('alerting.telegram_webhook_not_registered', { orgId, channelId, reason: result.reason });
    });
  }
}
