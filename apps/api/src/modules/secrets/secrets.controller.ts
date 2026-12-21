// S6 secrets: list (names and types, never values), create, change or rotate, delete. Values are write-only: they are encrypted
// before the insert, never answered, logged, audited or kept for an Idempotency-Key (the answer has no field for them).
// Who: `secrets.manage` (admin, company-wide in core/config, Q-54 provisional). A limited member is refused by the central check
// today; the handlers still apply access.ts, which takes effect when T-147 lets such a member through (see the T-033 report).
import { Controller, Inject } from '@nestjs/common';
import { secretsCreate, secretsDelete, secretsList, secretsUpdate } from '@dozor/contracts/secrets';
import type { Keyring } from '@dozor/crypto/keyring';
import { ApiError, Ctx, FoundationError, KEYRING, LOGGER, type Logger, type RequestContext, Route } from '../../app/index.ts';
import { type EnvScope, liveScope, mayChangeWhole, mayWriteValues, type Reader, seesSecret, shownSecret, shownValueEnvIds, visibleCheckIds } from './access.ts';
import { archivedEnvIds, caExpiries, companyEnvIds, countSecrets, loadSecrets, lockCompany, readValues, secretNameTaken, setNotAfter, writeValue } from './store.ts';
import { type ChannelUses, channelsRefusal, channelsUse, channelUses, checkUses, headerUses } from './usage.ts';
import { checkValue, type SecretType, type ValueUsage, valueError } from './values.ts';
import { type StoredSecret, secretAudit, secretView } from './view.ts';

/** The list of the contract holds at most this many secrets, so a company has at most this many. */
export const MAX_SECRETS = 1000;

type Tenant = NonNullable<RequestContext['tenant']>;
interface ValueWrite {
  readonly env_id: string | null;
  readonly value: string;
}

function tenantOf(ctx: RequestContext): Tenant {
  if (ctx.tenant === null) throw new FoundationError('a company route runs in a tenant scope');
  return ctx.tenant;
}

/** The member as the handlers see it; an archived environment of their scope grants nothing (Q-65). */
function readerOf(ctx: RequestContext, archived: ReadonlySet<string>): Reader {
  if (ctx.member === null) throw new ApiError('forbidden', 'only a member of the company manages secrets');
  return { role: ctx.member.role, envScope: liveScope(ctx.member.envScope === null ? null : ctx.member.envScope.map((id) => id.toLowerCase()), archived) };
}

const envsOf = (secret: StoredSecret): (string | null)[] => secret.values.map((value) => value.envId);
const normalised = (values: readonly ValueWrite[]): ValueWrite[] => values.map((v) => ({ env_id: v.env_id === null ? null : v.env_id.toLowerCase(), value: v.value }));
const scopeDenied = (field?: string): ApiError =>
  new ApiError('env_scope_denied', 'not allowed with access limited to some environments', field === undefined ? {} : { field });

/**
 * Each environment at most once, each a (still existing) environment of the company unless the secret already has a value there; never
 * an archived one (Q-65: a value kept for a restore is not rotated while archived).
 */
function checkPlaces(values: readonly ValueWrite[], companyEnvs: readonly string[], known: readonly (string | null)[], archived: ReadonlySet<string>): void {
  const seen = new Set<string | null>();
  values.forEach((value, index) => {
    const field = `body.values.${String(index)}.env_id`;
    if (seen.has(value.env_id)) throw new ApiError('validation_failed', 'an environment is named twice', { field });
    seen.add(value.env_id);
    if (value.env_id !== null && (archived.has(value.env_id) || (!known.includes(value.env_id) && !companyEnvs.includes(value.env_id)))) {
      throw new ApiError('validation_failed', 'not an environment of this company', { field });
    }
  });
}

/** Every value against the type and the uses; the CA expiry of each (null unless the type is `ca_cert`), stored beside it. */
function checkWrites(type: SecretType, values: readonly ValueWrite[], usage: ValueUsage): (Date | null)[] {
  return values.map((value, index) => {
    const checked = checkValue(type, value.value, usage);
    if (!checked.ok) throw valueError(checked.problem, `body.values.${String(index)}.value`);
    return checked.caExpiresAt;
  });
}

async function usageOf(tenant: Tenant, name: string): Promise<ValueUsage> {
  const { webhooks, telegrams } = await channelUses(tenant, name);
  return { headers: await headerUses(tenant, name), webhooks, telegrams };
}

/** The 409 of a secret that channels name (webhook signing keys since T-177, telegram bot tokens since T-370), naming them. */
const channelsConflict = (uses: ChannelUses, field?: string): ApiError => new ApiError('conflict', channelsRefusal(uses), field === undefined ? {} : { field });

@Controller()
export class SecretsController {
  constructor(
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  /** The answer for one stored secret, as the reader may see it. */
  private async view(tenant: Tenant, reader: Reader, stored: StoredSecret, archived: ReadonlySet<string>): Promise<unknown> {
    const secret = shownSecret(stored, archived);
    const uses = (await checkUses(tenant, secret.name)).get(secret.name) ?? [];
    const envIds = reader.envScope === null ? [] : await companyEnvIds(tenant, false);
    const shown = shownValueEnvIds(reader.envScope, envsOf(secret));
    const expiry = secret.type === 'ca_cert' ? ((await caExpiries(tenant, this.keyring, this.logger, [{ id: secret.id, envIds: shown }])).get(secret.id) ?? null) : null;
    return secretView(secret, visibleCheckIds(reader, uses, envIds), reader.envScope, expiry);
  }

  private async reload(tenant: Tenant, id: string): Promise<StoredSecret> {
    const [secret] = await loadSecrets(tenant, id);
    if (secret === undefined) throw new FoundationError('a secret written in this transaction is missing');
    return secret;
  }

  @Route(secretsList)
  async list(@Ctx() ctx: RequestContext<typeof secretsList>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const archived = await archivedEnvIds(tenant);
    const reader = readerOf(ctx, archived);
    const scope: EnvScope = reader.envScope;
    const secrets = (await loadSecrets(tenant))
      .map((secret) => shownSecret(secret, archived))
      .filter((secret) => seesSecret(scope, envsOf(secret)))
      .slice(0, MAX_SECRETS);
    const uses = await checkUses(tenant);
    const envIds = scope === null ? [] : await companyEnvIds(tenant, false);
    const cas = secrets.filter((secret) => secret.type === 'ca_cert').map((secret) => ({ id: secret.id, envIds: shownValueEnvIds(scope, envsOf(secret)) }));
    const expiries = await caExpiries(tenant, this.keyring, this.logger, cas);
    return secrets.map((secret) => secretView(secret, visibleCheckIds(reader, uses.get(secret.name) ?? [], envIds), scope, expiries.get(secret.id) ?? null));
  }

  @Route(secretsCreate)
  async create(@Ctx() ctx: RequestContext<typeof secretsCreate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const archived = await archivedEnvIds(tenant);
    const reader = readerOf(ctx, archived);
    const { models, transaction, orgId } = tenant;
    const { name, type } = ctx.body;
    const values = normalised(ctx.body.values);
    if (!mayWriteValues(reader.envScope, values.map((v) => v.env_id))) throw scopeDenied('body.values');
    // Creations of one company one after the other: the count and the name check below cannot both pass for two requests.
    // The company row first, then its environments (parent before child).
    await lockCompany(tenant);
    checkPlaces(values, await companyEnvIds(tenant, true), [], archived);
    if ((await countSecrets(tenant)) >= MAX_SECRETS) throw new ApiError('limit_reached', `a company has at most ${String(MAX_SECRETS)} secrets`);
    if (await secretNameTaken(tenant, name)) throw new ApiError('conflict', 'a secret with this name exists', { field: 'body.name' });
    // A check may already name the secret (a reference saved before, or a secret deleted and created again).
    const expiries = checkWrites(type, values, await usageOf(tenant, name));

    const row = await models.Secret.create({ orgId, name, type }, { transaction });
    for (const [index, value] of values.entries()) await writeValue(tenant, this.keyring, row.id, value.env_id, value.value, expiries[index] ?? null);
    const created = await this.reload(tenant, row.id);
    await ctx.audit.record({ objectType: 'secret', objectId: created.id, after: secretAudit(created) });
    return this.view(tenant, reader, created, archived);
  }

  @Route(secretsUpdate)
  async update(@Ctx() ctx: RequestContext<typeof secretsUpdate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const archived = await archivedEnvIds(tenant);
    const reader = readerOf(ctx, archived);
    const { models, transaction } = tenant;
    const [stored] = await loadSecrets(tenant, ctx.params.id, 'change');
    if (stored === undefined || !seesSecret(reader.envScope, envsOf(stored))) throw new ApiError('not_found', 'no such secret');
    const writes = normalised(ctx.body.values ?? []);
    const name = ctx.body.name ?? stored.name;
    // The values are judged by the type the secret will have: the STORED one when the body does not repeat it.
    const type: SecretType = ctx.body.type ?? stored.type;
    const renamed = name !== stored.name;
    const retyped = type !== stored.type;

    if (!mayWriteValues(reader.envScope, writes.map((v) => v.env_id))) throw scopeDenied('body.values');
    if ((renamed || retyped) && !mayChangeWhole(reader.envScope, envsOf(stored))) throw scopeDenied(renamed ? 'body.name' : 'body.type');
    if (writes.length > 0) checkPlaces(writes, await companyEnvIds(tenant, true), envsOf(stored), archived);

    if (renamed || retyped) {
      // Checks name the secret and expect its type (T-032): a change would break them silently.
      const used = ((await checkUses(tenant, stored.name)).get(stored.name) ?? []).length > 0;
      if (used && renamed) throw new ApiError('conflict', 'checks use this secret by its name; change them first', { field: 'body.name' });
      if (used && retyped) throw new ApiError('conflict', 'checks use this secret with its type; change them first', { field: 'body.type' });
      // Webhook and telegram channels name it too and accept only a password or token secret (alerting channels.ts, T-310, T-370).
      const channels = await channelUses(tenant, stored.name);
      if (channelsUse(channels)) throw channelsConflict(channels, renamed ? 'body.name' : 'body.type');
    }
    if (renamed && (await secretNameTaken(tenant, name, stored.id))) throw new ApiError('conflict', 'a secret with this name exists', { field: 'body.name' });

    const usage = await usageOf(tenant, name);
    const expiries = checkWrites(type, writes, usage);
    // Values that stay must fit a new type, and the uses of a new name. With a new type their stored expiry is that of the new reading.
    const kept = envsOf(stored).filter((envId) => !writes.some((w) => w.env_id === envId));
    const keptExpiries = new Map<string | null, Date | null>();
    if (kept.length > 0 && (renamed || retyped)) {
      const field = retyped ? 'body.type' : 'body.name';
      for (const [envId, plain] of await readValues(tenant, this.keyring, this.logger, stored.id, kept)) {
        if (plain === null) throw new ApiError('validation_failed', 'a stored value cannot be read; send new values', { field });
        const checked = checkValue(type, plain.expose(), usage);
        if (!checked.ok) throw valueError(checked.problem, field);
        keptExpiries.set(envId, checked.caExpiresAt);
      }
    }

    if (renamed || retyped) await models.Secret.update({ name, type }, { where: { id: stored.id }, transaction });
    if (retyped) for (const [envId, notAfter] of keptExpiries) await setNotAfter(tenant, stored.id, envId, notAfter);
    for (const [index, value] of writes.entries()) await writeValue(tenant, this.keyring, stored.id, value.env_id, value.value, expiries[index] ?? null);
    const after = await this.reload(tenant, stored.id);
    const rotated = writes.map((w) => w.env_id);
    const [onlyEnv] = rotated;
    await ctx.audit.record({
      objectType: 'secret',
      objectId: stored.id,
      ...(rotated.length === 1 && onlyEnv !== undefined && onlyEnv !== null ? { envId: onlyEnv } : {}),
      before: secretAudit(stored),
      after: secretAudit(after, rotated.length > 0 ? rotated : undefined),
    });
    return this.view(tenant, reader, after, archived);
  }

  @Route(secretsDelete)
  async remove(@Ctx() ctx: RequestContext<typeof secretsDelete>): Promise<undefined> {
    const tenant = tenantOf(ctx);
    const reader = readerOf(ctx, await archivedEnvIds(tenant));
    const { models, transaction } = tenant;
    const [stored] = await loadSecrets(tenant, ctx.params.id, 'delete');
    if (stored === undefined || !seesSecret(reader.envScope, envsOf(stored))) throw new ApiError('not_found', 'no such secret');
    if (!mayChangeWhole(reader.envScope, envsOf(stored))) throw scopeDenied();
    // Allowed while checks use it (the screen of T-042 warns); those checks then fail with a missing secret. Refused while a webhook
    // channel signs with it: the worker never sends unsigned, so the channel would go silent (T-177, found during T-339). Refused while
    // a telegram channel's company bot is it: the worker could no longer send as that bot (T-370, owner answer of 2026-12-20). The
    // secret row is locked above and a channel save locks it FOR SHARE, so a channel saved concurrently is either counted here or finds
    // no secret.
    const channels = await channelUses(tenant, stored.name);
    if (channelsUse(channels)) throw channelsConflict(channels);
    await models.Secret.destroy({ where: { id: stored.id }, transaction });
    await ctx.audit.record({ objectType: 'secret', objectId: stored.id, before: secretAudit(stored) });
    return undefined;
  }
}
