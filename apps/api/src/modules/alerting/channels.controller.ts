// Notification channels (G4, API.md): list, create, change, test. Company-wide objects: viewing is `view` and changing is
// `integrations.manage` (admin, Q-54 provisional), both of reach `company`, so a member limited to some environments is refused by the
// foundation before a handler runs. Every route is for a signed-in person (USER auth of the contract).
import { Controller, Inject } from '@nestjs/common';
import { can } from '@dozor/core/config';
import { channelsCreate, channelsList, channelsTest, channelsUpdate } from '@dozor/contracts/channels';
import type { Secret as Hidden } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { ApiError, Ctx, callerOf, detached, LOGGER, type Logger, PROBE_SLOTS, type ProbeSlots, type RequestContext, Route } from '../../app/index.ts';
import { type ChannelTester, TEST_CAPS, TEST_ERRORS, type TestRequest, type TestResult } from './channel-test.ts';
import { assertSecretsUsable, channelAnswer, channelAudit, CHANNELS_MANAGE, MAX_CHANNELS, secretRefsOf, testPlace } from './channels.ts';
import { tenantOf } from './access.ts';
import type { AlertingStore, ChannelRecord, ReferencedSecret, Tenant } from './store.ts';
import type { TelegramBots } from './telegram.ts';
import { ALERTING_STORE, CHANNEL_TESTER, TELEGRAM_BOTS } from './tokens.ts';

/** Whether the caller may manage channels and so reads webhook URLs whole. A caller who is not a member of the company (a token) does not. */
const mayManage = (ctx: RequestContext): boolean => ctx.member !== null && can(ctx.member, CHANNELS_MANAGE);
const notFound = (): ApiError => new ApiError('not_found', 'no such channel');
/** The config as stored: the parsed contract value without undefined members. */
const plain = (config: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(config ?? {})) as Record<string, unknown>;
/** How long the registration of a company bot's webhook after a create may take. */
const REGISTER_TIMEOUT_MS = 10_000;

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
    const config = body.config === undefined ? plain(before.config) : plain(body.config);
    // A config that is sent is checked again, also when its references did not change: a secret may have been rotated since.
    const secrets = body.config === undefined ? new Map<string, ReferencedSecret>() : await assertSecretsUsable(this.store, t, config);
    const row = await this.store.updateChannel(t, before.id, { name: body.name ?? before.name, config, enabled: body.enabled ?? before.enabled });
    await ctx.audit.record({ objectType: 'notification_channel', objectId: before.id, before: channelAudit(before), after: channelAudit(row) });
    if (body.config !== undefined) await this.#registerBotAfterCommit(ctx, t, row, secrets);
    return channelAnswer(row, mayManage(ctx));
  }

  /**
   * Step 1 reads the channel and the value it signs or sends with; step 2 sends with no transaction held (app/probe-steps.ts); nothing
   * is written (not audited by the contract, settle `none`).
   */
  @Route(channelsTest)
  async test(@Ctx() ctx: RequestContext<typeof channelsTest>): Promise<unknown> {
    const t = tenantOf(ctx);
    const row = await this.store.findChannel(t, ctx.params.id, 'none');
    if (row === null) throw notFound();
    this.slots.check(TEST_CAPS, t.orgId, callerOf(ctx.principal));
    const config = plain(row.config);
    const refs = secretRefsOf(config);
    const secrets = refs.length === 0 ? new Map<string, ReferencedSecret>() : await this.store.lockSecrets(t, refs.map((r) => r.name));
    const valueOf = async (field: 'hmac_secret' | 'bot_token'): Promise<Hidden<string> | null | 'unusable'> => {
      const ref = refs.find((r) => r.field === field);
      if (ref === undefined) return null;
      const secret = secrets.get(ref.name);
      const place = secret === undefined ? undefined : testPlace(secret);
      if (secret === undefined || place === undefined) return 'unusable';
      return (await this.store.readSecretValues(t, secret.id, [place])).get(place) ?? 'unusable';
    };
    let probe: (signal: AbortSignal) => Promise<TestResult>;
    if (row.type === 'webhook') {
      const secret = await valueOf('hmac_secret');
      const url = config['url'];
      if (secret === 'unusable' || typeof url !== 'string') probe = () => Promise.resolve({ ok: false, error: TEST_ERRORS.secret });
      else {
        const request: TestRequest = { type: 'webhook', url, secret };
        probe = (signal) => this.tester.test(request, signal);
      }
    } else if (row.type === 'telegram') {
      const token = await valueOf('bot_token');
      const request: TestRequest = { type: 'telegram', channelId: row.id };
      if (token === 'unusable') probe = () => Promise.resolve({ ok: false, error: TEST_ERRORS.secret });
      // INTERIM Q-114 (T-311): the shared bot never posts a test into a chat nobody proved the company owns; nothing is sent.
      else if (token === null) probe = () => Promise.resolve({ ok: false, error: TEST_ERRORS.sharedBot });
      else if (this.telegram.enabled) {
        // A company bot: its webhook is registered again on every test (T-053), then the test message itself.
        probe = async (signal) => {
          const registered = await this.telegram.register(row.id, token, signal);
          if (!registered.ok) return { ok: false, error: TEST_ERRORS.unsupported };
          return this.tester.test(request, signal);
        };
      } else probe = (signal) => this.tester.test(request, signal);
    } else {
      const request: TestRequest = { type: row.type === 'email' ? 'email' : 'push', channelId: row.id };
      probe = (signal) => this.tester.test(request, signal);
    }
    return detached<TestResult>({
      caps: TEST_CAPS,
      probe,
      settle: { kind: 'none', run: (end) => (end.kind === 'done' ? end.value : { ok: false, error: TEST_ERRORS.timedOut }) },
    });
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
