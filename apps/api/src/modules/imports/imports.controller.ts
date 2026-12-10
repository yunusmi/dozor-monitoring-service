// POST /imports/{source} (dry run) and POST /imports/{source}/apply (T-084, API.md line 79, Q3). Admins only (imports.manage, reach
// company: a member limited to some environments is refused by the foundation).
//  - `file`: the export is read and judged in the transaction of the request.
//  - `url` (+ `token`): the request runs in the steps of app/probe-steps.ts (T-202, the T-291 pattern): step 1 authorises, audits the
//    attempt of an apply (source and host, never the token or the path) and takes a fetch slot; step 2 fetches with no transaction
//    or connection held; step 3 reads the rights of the caller again (the pipeline, then the member for the handlers: calls.ts
//    memberNow) and judges and creates in a new short transaction.
// The judging and creating part (the file, or step 3) holds an import slot (IMPORT_CAPS): one per company and caller at once IN THIS
// PROCESS (several replicas do not share it, README.md), released when the work ends, before the COMMIT of its transaction.
// Apply never trusts a preview: it reads the export again and every object goes through the rules of its module (engine.ts).
// The token is only ever put into the header of the fetch: it is not stored, logged, audited or answered, and its value is not part
// of the Idempotency-Key request hash (app/idempotency.ts UNHASHED_BODY_FIELDS).
import { Controller, Inject } from '@nestjs/common';
import { importsApply, importsDryRun } from '@dozor/contracts/imports';
import { ApiError, callerOf, Ctx, detached, type ProbeEnd, PROBE_SLOTS, type ProbeSlots, type RequestContext, Route } from '../../app/index.ts';
import { tenantOf } from '../services/access.ts';
import { memberNow, type Run } from './calls.ts';
import { type Creators, execute, type Outcome } from './engine.ts';
import { checkedUrl, FetchError, FetchProgress, type FetchSettings } from './fetch.ts';
import { FormatError, type Json } from './json.ts';
import { FETCH_CAPS, IMPORT_CAPS } from './limits.ts';
import type { Discovery } from './model.ts';
import { discoverDocuments, discoverFile, fetchable, fetchDocuments, type Source } from './sources.ts';
import { IMPORT_CREATORS, IMPORT_FETCH } from './tokens.ts';

type Mode = 'dry_run' | 'apply';
type Fetched = { readonly kind: 'documents'; readonly docs: Json[] } | { readonly kind: 'failed'; readonly error: FetchError | FormatError };

/** The contract lists at most this many entries of each list. */
const MAX_LIST = 5000;

/** A refused export as an API error at the field it came from; the message is one of a fixed set. */
function formatError(error: FormatError, field: 'body.file' | 'body.url'): ApiError {
  if (error.problem === 'too_large') return new ApiError('payload_too_large', error.message, { field });
  if (error.problem === 'yaml') return new ApiError('unsupported', error.message, { field });
  if (error.problem === 'too_many_objects') return new ApiError('limit_reached', error.message, { field });
  return new ApiError('validation_failed', error.message, { field });
}

/**
 * A source that answered and then ran out of time (one request over its time-out, or the whole fetch over FETCH_TOTAL_TIMEOUT_MS: a
 * large PagerDuty account is read in many requests). PRODUCT PARAMETER (T-319): `unavailable`, as other third parties that fail
 * (auth/oauth.ts); the message points to the export file, which has no time limit of a fetch.
 */
const SLOW_SOURCE = 'the source answered too slowly: try again later, or import its export file';

/**
 * A failed fetch as an API error. A refused, unknown or silent address are one answer (fetch.ts): a time-out is that answer too,
 * unless the source had already answered (`progress`), when it is a slow source and says so.
 */
function fetchError(error: FetchError, progress: FetchProgress): ApiError {
  switch (error.failure) {
    case 'url':
      return new ApiError('validation_failed', 'not a URL that can be fetched', { field: 'body.url' });
    case 'scheme':
      return new ApiError('validation_failed', 'the address must use https', { field: 'body.url' });
    case 'timeout':
      if (progress.answered) return new ApiError('unavailable', SLOW_SOURCE, { field: 'body.url' });
      return new ApiError('target_blocked', 'the address cannot be reached from Dozor', { field: 'body.url' });
    case 'unreachable':
      return new ApiError('target_blocked', 'the address cannot be reached from Dozor', { field: 'body.url' });
    case 'refused_token':
      return new ApiError('validation_failed', 'the source refused the token', { field: 'body.token' });
    case 'redirect':
      return new ApiError('validation_failed', 'the source answered with a redirect; give the final address', { field: 'body.url' });
    case 'status':
      return new ApiError('validation_failed', `the source answered with status ${String(error.status ?? 0)}`, { field: 'body.url' });
    case 'too_large':
      return new ApiError('payload_too_large', 'the answer of the source is too large', { field: 'body.url' });
    case 'encoding':
      return new ApiError('validation_failed', 'the source answered in an encoding that is not read', { field: 'body.url' });
  }
}

/** The 429 of a busy import slot in words of imports (the slots speak of network checks); any other error as it is. */
function importBusy(error: unknown): unknown {
  if (!(error instanceof ApiError) || error.code !== 'rate_limited') return error;
  const retryAfter = String(Math.ceil(IMPORT_CAPS.timeoutMs / 1000));
  return new ApiError('rate_limited', 'another import is running, try again when it ends', { headers: { 'retry-after': retryAfter } });
}

/** Runs the judging and creating part of an import in a slot (IMPORT_CAPS): 429 when the company, the caller or the process is busy. */
async function inSlot<T>(slots: ProbeSlots, orgId: string, caller: string, work: () => Promise<T>): Promise<T> {
  let lease: { release(): void };
  try {
    lease = slots.acquire(IMPORT_CAPS, orgId, caller);
  } catch (error) {
    throw importBusy(error);
  }
  try {
    return await work();
  } finally {
    lease.release();
  }
}

/** A printable ASCII token: anything else could not be sent in a header (and would make Node throw), so it is refused first. */
const TOKEN = /^[\x21-\x7e]+$/;

function answer(mode: Mode, discovery: Discovery, outcome: Outcome): unknown {
  const skipped = outcome.skipped.slice(0, MAX_LIST);
  if (mode === 'apply') return { created: { ...outcome.created }, skipped };
  return { found: discovery.found.slice(0, MAX_LIST), mapped: outcome.mapped.slice(0, MAX_LIST), skipped };
}

/** What an apply records in the audit log: counts only, never names of the export or the token. */
function summary(source: Source, via: 'file' | 'url', discovery: Discovery, outcome: Outcome): Record<string, unknown> {
  return { source, via, found: discovery.found.length, created: { ...outcome.created }, skipped: outcome.skipped.length };
}

@Controller()
export class ImportsController {
  constructor(
    @Inject(IMPORT_CREATORS) private readonly creators: Creators,
    @Inject(IMPORT_FETCH) private readonly fetch: FetchSettings,
    @Inject(PROBE_SLOTS) private readonly slots: ProbeSlots,
  ) {}

  @Route(importsDryRun)
  async dryRun(@Ctx() ctx: RequestContext<typeof importsDryRun>): Promise<unknown> {
    return this.#run(ctx, 'dry_run');
  }

  @Route(importsApply)
  async apply(@Ctx() ctx: RequestContext<typeof importsApply>): Promise<unknown> {
    return this.#run(ctx, 'apply');
  }

  async #run(ctx: RequestContext<typeof importsDryRun> | RequestContext<typeof importsApply>, mode: Mode): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const source = ctx.params.source;
    const { file, url, token } = ctx.body;
    const caller = callerOf(ctx.principal);
    if (file !== undefined) {
      if (token !== undefined) throw new ApiError('validation_failed', 'a token is only sent with a url', { field: 'body.token' });
      return inSlot(this.slots, tenant.orgId, caller, async () => {
        let discovery: Discovery;
        try {
          discovery = discoverFile(source, file);
        } catch (error) {
          if (error instanceof FormatError) throw formatError(error, 'body.file');
          throw error;
        }
        const run: Run = { ctx, tenant, audit: ctx.audit, now: ctx.now, member: ctx.member, afterCommit: (callback) => ctx.afterCommit(callback) };
        const outcome = await execute(run, this.creators, discovery, mode);
        if (mode === 'apply') await ctx.audit.record({ objectType: 'import', after: summary(source, 'file', discovery, outcome) });
        return answer(mode, discovery, outcome);
      });
    }
    if (url === undefined) throw new ApiError('validation_failed', 'send either url or file', { field: 'body.url' });
    if (!fetchable(source)) throw new ApiError('unsupported', 'this source is imported from its export file', { field: 'body.url' });
    if (source === 'pagerduty' && token === undefined) throw new ApiError('validation_failed', 'PagerDuty needs an API key', { field: 'body.token' });
    if (token !== undefined && !TOKEN.test(token)) throw new ApiError('validation_failed', 'the token may hold printable ASCII characters only', { field: 'body.token' });
    // Shared by step 2 (marks it) and step 3 (reads it, also after the probe timed out); it only ever turns true.
    const progress = new FetchProgress();
    let host: string;
    try {
      host = checkedUrl(url, this.fetch.schemes).url.host;
    } catch (error) {
      if (error instanceof FetchError) throw fetchError(error, progress);
      throw error;
    }
    // A fetch that the caps would refuse at the end of step 1 is refused now, before anything is written.
    this.slots.check(FETCH_CAPS, tenant.orgId, caller);
    try {
      this.slots.check(IMPORT_CAPS, tenant.orgId, caller);
    } catch (error) {
      throw importBusy(error);
    }
    if (mode === 'apply') await ctx.audit.record({ action: 'imports.fetch', objectType: 'import', after: { source, host } });
    const settings = this.fetch;
    return detached<Fetched>({
      caps: FETCH_CAPS,
      probe: async (signal) => {
        try {
          return { kind: 'documents', docs: await fetchDocuments(settings, source, url, token, signal, progress) };
        } catch (error) {
          if (error instanceof FetchError || error instanceof FormatError) return { kind: 'failed', error };
          throw error;
        }
      },
      settle: {
        kind: 'transaction',
        run: async (end: ProbeEnd<Fetched>, step) => {
          if (end.kind === 'timed_out') throw fetchError(new FetchError('timeout'), progress);
          const fetched = end.value;
          if (fetched.kind === 'failed') throw fetched.error instanceof FetchError ? fetchError(fetched.error, progress) : formatError(fetched.error, 'body.url');
          let discovery: Discovery;
          try {
            discovery = discoverDocuments(source, fetched.docs);
          } catch (error) {
            if (error instanceof FormatError) throw formatError(error, 'body.url');
            throw error;
          }
          return inSlot(this.slots, tenant.orgId, caller, async () => {
            const member = await memberNow(step.tenant, ctx.member);
            const run: Run = { ctx, tenant: step.tenant, audit: step.audit, now: step.now, member, afterCommit: (callback) => step.afterCommit(callback) };
            const outcome = await execute(run, this.creators, discovery, mode);
            if (mode === 'apply') await step.audit.record({ objectType: 'import', after: summary(source, 'url', discovery, outcome) });
            return answer(mode, discovery, outcome);
          });
        },
      },
    });
  }
}
