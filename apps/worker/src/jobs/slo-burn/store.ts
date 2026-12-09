// What the SLO burn alerts and the digest read of the SLOs of a company, in its scope (dozor_app): the SLOs and the counts of their SLI over
// look-back windows. The counts are THE statement of the API budget (apps/api/src/modules/slo/store.ts `burnCounts`, README "Numbers"):
// availability is ok of ok + fail from the minute aggregate (no_data is no event), latency is fast of measured from the raw results; the
// results of every environment count (an SLO is company-wide, Q-51 limits only what a member sees). Every number is made by core.
// A stored SLO that cannot be read (its SLI or target) is reported and left out: never guessed at, never a burn of 0.
import { Sli } from '@dozor/contracts/slo';
import { parseTargetMilli, SloError, type WindowCounts } from '@dozor/core/slo';
import type { Query } from '../../notifier/core/rows.ts';

export interface StoredSli {
  readonly kind: 'availability' | 'latency';
  readonly checkIds: readonly string[];
  /** Latency only. */
  readonly thresholdMs: number | null;
}

export interface StoredSlo {
  readonly id: string;
  readonly name: string;
  /** Units of 0.001% (core TARGET_SCALE). */
  readonly targetMilli: number;
  readonly sli: StoredSli;
}

export type SloRead =
  | { readonly ok: true; readonly slo: StoredSlo }
  /** `problem` names the part that cannot be read, never a value. */
  | { readonly ok: false; readonly id: string | null; readonly problem: 'id' | 'name' | 'sli' | 'target' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** One stored row as the jobs read it. Pure. */
export function readSloRow(row: Readonly<Record<string, unknown>>): SloRead {
  const id = row['id'];
  if (typeof id !== 'string' || !UUID.test(id)) return { ok: false, id: null, problem: 'id' };
  const name = row['name'];
  if (typeof name !== 'string' || name.length < 1 || name.length > 120) return { ok: false, id, problem: 'name' };
  const sli = Sli.safeParse(row['sli']);
  if (!sli.success) return { ok: false, id, problem: 'sli' };
  const target = row['target'];
  let targetMilli: number;
  try {
    // numeric(6,3) text; 100.000 has no budget and is refused by core like anything malformed (Q-37 open).
    if (typeof target !== 'string') return { ok: false, id, problem: 'target' };
    targetMilli = parseTargetMilli(target);
  } catch (error) {
    if (error instanceof SloError) return { ok: false, id, problem: 'target' };
    throw error;
  }
  const s = sli.data;
  return {
    ok: true,
    slo: {
      id,
      name,
      targetMilli,
      sli: { kind: s.kind, checkIds: [...new Set(s.check_ids.map((c) => c.toLowerCase()))], thresholdMs: s.kind === 'latency' ? s.threshold_ms : null },
    },
  };
}

/** The SLOs of the company, by id, at most `limit`. */
export async function readSlos(query: Query, orgId: string, limit: number): Promise<SloRead[]> {
  const rows = await query('SELECT id::text AS id, name, sli, target::text AS target FROM slos WHERE org_id = $1 ORDER BY id LIMIT $2', [orgId, limit]);
  return rows.map(readSloRow);
}

/** The longest look-back window: the minute aggregate and the raw results are kept 30 days; the rules of the spec need 3 days. */
const MAX_WINDOW_MS = 7 * 86_400_000;

/** A count of Postgres (bigint arrives as text). */
function toCount(value: unknown): number {
  const n = typeof value === 'string' && /^[0-9]{1,16}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(n)) throw new Error('a count of an unexpected shape');
  return n;
}

/**
 * Bad and total events of the SLI over each look-back window of `windowsMs` that ends at `toMs` (a whole minute), in that order, as core
 * reads them (WindowCounts). One statement over the longest window.
 */
export async function burnCounts(query: Query, sli: StoredSli, toMs: number, windowsMs: readonly number[]): Promise<WindowCounts[]> {
  if (windowsMs.length === 0) return [];
  const longest = Math.max(...windowsMs);
  if (!Number.isSafeInteger(toMs) || !windowsMs.every((ms) => Number.isSafeInteger(ms) && ms > 0) || longest > MAX_WINDOW_MS) {
    throw new RangeError('burn windows: bad input');
  }
  if (new Set(windowsMs).size !== windowsMs.length) throw new RangeError('burn windows: a window repeats');
  if (sli.checkIds.length === 0) return windowsMs.map((windowMs) => ({ windowMs, bad: 0, total: 0 }));
  // $1 the start of the longest window, $2 toMs, $3 the checks, then the start of each window.
  const params: unknown[] = [new Date(toMs - longest), new Date(toMs), [...sli.checkIds]];
  const starts = windowsMs.map((ms) => {
    params.push(new Date(toMs - ms));
    return `$${String(params.length)}`;
  });
  let sql: string;
  if (sli.kind === 'availability') {
    const columns = starts.map(
      (at, k) =>
        `coalesce(sum(total - failed - no_data) FILTER (WHERE bucket >= ${at}), 0)::text AS good_${String(k)}, ` +
        `coalesce(sum(total - no_data) FILTER (WHERE bucket >= ${at}), 0)::text AS total_${String(k)}`,
    );
    sql = `SELECT ${columns.join(', ')} FROM check_results_1m_of_org WHERE check_id = ANY ($3::uuid[]) AND bucket >= $1 AND bucket < $2`;
  } else {
    if (sli.thresholdMs === null || !Number.isSafeInteger(sli.thresholdMs) || sli.thresholdMs < 1) throw new RangeError('a latency SLI without a threshold');
    params.push(sli.thresholdMs);
    const limit = `$${String(params.length)}`;
    const columns = starts.map(
      (at, k) =>
        `(count(*) FILTER (WHERE latency_ms < ${limit} AND time >= ${at}))::text AS good_${String(k)}, ` +
        `(count(latency_ms) FILTER (WHERE time >= ${at}))::text AS total_${String(k)}`,
    );
    sql = `SELECT ${columns.join(', ')} FROM check_results_of_org WHERE check_id = ANY ($3::uuid[]) AND time >= $1 AND time < $2`;
  }
  const row = (await query(sql, params))[0];
  if (row === undefined) throw new Error('the counts of an SLI gave no row');
  return windowsMs.map((windowMs, k) => {
    const good = toCount(row[`good_${String(k)}`]);
    const total = toCount(row[`total_${String(k)}`]);
    if (good > total) throw new Error('more good events than events');
    return { windowMs, bad: total - good, total };
  });
}
