// What a run needs from the database, read in the scope of the job's company (dozor_app, RLS) at the moment the run starts: the check
// as it is now (a job carries keys only), the address of the environment, and the secrets its config references.
//
// Secrets are decrypted here, in the runner, at the last moment and only those the config names, with the value of the run's
// environment before the common one. The isolated thread gets these plaintexts and nothing else: decrypting inside the thread would
// need the master key there, and the key of the `secret-value` purpose opens every value of every company (HKDF per purpose, not per
// value), which is far more than one run needs. Values are never logged; an unreadable one is named by its secret id only.
import { CONFIGS } from '@dozor/contracts/common';
import { decrypt } from '@dozor/crypto/envelope';
import type { Keyring } from '@dozor/crypto/keyring';
import type { AppDatabase, Scope } from '@dozor/database/client';
import type { RunJob } from '../jobs/job.ts';
import type { Logger } from '../logger.ts';
import type { RunResult } from '../runner/runner.ts';
import { cleartextCredentials } from './cleartext.ts';
import { runnerResult } from './result.ts';
import { CLEARTEXT_CREDENTIALS } from './rules.ts';
import { CLOUD_KINDS, type CloudKind, secretNames } from './task.ts';

/** A task without the parts the runner adds (previous state, clock, network). */
export interface PreparedTask {
  readonly kind: CloudKind;
  readonly config: unknown;
  readonly baseUrl: string | null;
  readonly secrets: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly intervalS: number;
}

/** Ready to run, or a result decided without running (the check is gone, not runnable here, or misconfigured). */
export type Prepared = { readonly kind: 'task'; readonly task: PreparedTask } | { readonly kind: 'result'; readonly result: RunResult };

const CHECK_SQL = `SELECT c.kind, c.config, c.interval_s, c.timeout_ms, c.run_from, c.env_ids, c.cloud_paused_reason, se.base_url, se.enabled, se.address_via, e.archived_at,
    (e.id IS NOT NULL) AS env_found, (se.env_id IS NOT NULL) AS service_env_found
  FROM checks c
  LEFT JOIN service_envs se ON se.org_id = c.org_id AND se.service_id = c.service_id AND se.env_id = $2
  LEFT JOIN environments e ON e.org_id = c.org_id AND e.id = $2
  WHERE c.org_id = $3 AND c.id = $1`;

// One row per name at most: the value of the environment wins over the common one (env_id NULL).
const SECRETS_SQL = `SELECT DISTINCT ON (s.name) s.id, s.name, v.env_id, v.value_enc
  FROM secrets s JOIN secret_values v ON v.org_id = s.org_id AND v.secret_id = s.id
  WHERE s.org_id = $3 AND s.name = ANY ($1::text[]) AND (v.env_id = $2 OR v.env_id IS NULL)
  ORDER BY s.name, v.env_id NULLS LAST`;

const isCloudKind = (kind: unknown): kind is CloudKind => typeof kind === 'string' && (CLOUD_KINDS as readonly string[]).includes(kind);

export interface CheckLoaderOptions {
  readonly db: AppDatabase<unknown>;
  readonly keyring: Keyring;
  readonly logger: Logger;
  /** Time limit of the read (scope timeout). */
  readonly scopeTimeoutMs?: number;
}

export class CheckLoader {
  readonly #o: CheckLoaderOptions;

  constructor(options: CheckLoaderOptions) {
    this.#o = options;
  }

  /** Throws only when the database cannot be read (the consumer retries the job). */
  async prepare(job: RunJob, signal: AbortSignal): Promise<Prepared> {
    return this.#o.db.tenant(job.orgId, { timeoutMs: this.#o.scopeTimeoutMs ?? 10_000, signal }, (scope) => this.#prepare(scope, job));
  }

  async #prepare({ query }: Scope<unknown>, job: RunJob): Promise<Prepared> {
    const [row] = await query(CHECK_SQL, [job.checkId, job.envId, job.orgId]);
    // a deleted check: the writer drops the result (its due row is gone too)
    if (row === undefined) return result(job.kind, 'check_not_runnable', { reason: 'deleted' });
    const kind = row['kind'];
    if (!isCloudKind(kind)) return result(null, 'check_not_runnable', { reason: 'kind' });
    // The check changed after the job was published. Its run is not made; the answer is a no_data result with the code, as for
    // every run the runner does not make (the writer stores it; a round ignores a location it does not expect).
    const runFrom = row['run_from'];
    if (!Array.isArray(runFrom) || !runFrom.includes(job.location)) return result(kind, 'check_not_runnable', { reason: 'location' });
    // Its cloud runs were paused after the job was published (T-353: the confirmation of its domain ended); any reason is a pause.
    if (row['cloud_paused_reason'] !== null) return result(kind, 'check_not_runnable', { reason: 'cloud_paused' });
    const envIds = row['env_ids'];
    if (envIds !== null && (!Array.isArray(envIds) || !envIds.includes(job.envId))) return result(kind, 'check_not_runnable', { reason: 'environment_removed' });
    if (row['env_found'] !== true || row['archived_at'] !== null) return result(kind, 'check_not_runnable', { reason: 'environment' });
    if (row['service_env_found'] !== true || row['enabled'] !== true) return result(kind, 'check_not_runnable', { reason: 'environment_disabled' });
    // only an agent reaches this address: the cloud never probes it
    if (row['address_via'] !== 'cloud') return result(kind, 'check_not_runnable', { reason: 'agent_address' });
    const parsed = CONFIGS[kind]('req').safeParse(row['config']);
    if (!parsed.success) return result(kind, 'config_invalid');
    const config: unknown = parsed.data;
    const baseUrl = typeof row['base_url'] === 'string' ? row['base_url'] : null;
    const cleartext = cleartextCredentials(kind, config, baseUrl);
    if (cleartext !== null && CLEARTEXT_CREDENTIALS === 'refuse') return result(kind, 'cleartext_credentials', { field: cleartext });
    const names = secretNames(config);
    const secrets: Record<string, string> = {};
    if (names.length > 0) {
      const values = await query(SECRETS_SQL, [names, job.envId, job.orgId]);
      for (const value of values) {
        const name = String(value['name']);
        const envId = typeof value['env_id'] === 'string' ? value['env_id'] : null;
        const secretId = String(value['id']);
        try {
          const plain = decrypt(this.#o.keyring, { purpose: 'secret-value', orgId: job.orgId, secretId, environmentId: envId }, value['value_enc'] as Uint8Array);
          secrets[name] = plain.expose();
        } catch {
          // DecryptError carries nothing; the place of the value is enough to find it
          this.#o.logger.warn('runner.secret_unreadable', { object: 'secret', id: secretId, envId: envId ?? 'default' });
          return result(kind, 'secret_missing', { reason: 'unreadable' });
        }
      }
      // A referenced secret without a value is a configuration problem of the company, never a failure of the target (a missing
      // password must not turn into an alert about a refused login).
      if (names.some((name) => !Object.prototype.hasOwnProperty.call(secrets, name))) return result(kind, 'secret_missing');
    }
    return {
      kind: 'task',
      task: {
        kind,
        config,
        baseUrl,
        secrets,
        timeoutMs: Number(row['timeout_ms']),
        intervalS: Number(row['interval_s']),
      },
    };
  }
}

function result(kind: CloudKind | null, code: Parameters<typeof runnerResult>[1], params: Record<string, string> = {}): Prepared {
  return { kind: 'result', result: runnerResult(kind, code, params) };
}
