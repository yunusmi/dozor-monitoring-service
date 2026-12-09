// What the SLO burn alerts and the digest read of the SLOs of a company, in its scope (dozor_app): the SLOs and the counts of their SLI over
// look-back windows. The counts follow the API budget (apps/api/src/modules/slo/store.ts `burnCounts`, README "Numbers"): availability
// is ok of ok + fail from the minute aggregate (no_data is no event), latency is fast of measured from the raw results; the results of
// every environment count (an SLO is company-wide, Q-51 limits only what a member sees). Every number is made by core.
// The counts of ALL the SLOs read in a pass come from at most two statements (one per SLI kind), never one per SLO.
// A stored SLO that cannot be read (its SLI or target) is reported and left out: never guessed at, never a burn of 0.
import { Sli } from '@dozor/contracts/slo';
import { parseTargetMilli, SloError, type WindowCounts } from '@dozor/core/slo';
import type { Query } from '../../notifier/core/rows.ts';
import { versionOf } from '../../notifier/digest/once-log.ts';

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
  /** updated_at (ms) of the row, null when unknown: the version of the once-only warnings. */
  readonly version: number | null;
}

export type SloRead =
  | { readonly ok: true; readonly slo: StoredSlo }
  /** `problem` names the part that cannot be read, never a value; `version` is updated_at (ms) of the row, null when unknown. */
  | { readonly ok: false; readonly id: string | null; readonly version: number | null; readonly problem: 'id' | 'name' | 'sli' | 'target' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** One stored row as the jobs read it. Pure. */
export function readSloRow(row: Readonly<Record<string, unknown>>): SloRead {
  const id = row['id'];
  const version = versionOf(row['updated_at']);
  if (typeof id !== 'string' || !UUID.test(id)) return { ok: false, id: null, version, problem: 'id' };
  const name = row['name'];
  if (typeof name !== 'string' || name.length < 1 || name.length > 120) return { ok: false, id, version, problem: 'name' };
  const sli = Sli.safeParse(row['sli']);
  if (!sli.success) return { ok: false, id, version, problem: 'sli' };
  const target = row['target'];
  let targetMilli: number;
  try {
    // numeric(6,3) text; 100.000 has no budget and is refused by core like anything malformed (Q-37 open).
    if (typeof target !== 'string') return { ok: false, id, version, problem: 'target' };
    targetMilli = parseTargetMilli(target);
  } catch (error) {
    if (error instanceof SloError) return { ok: false, id, version, problem: 'target' };
    throw error;
  }
  const s = sli.data;
  return {
    ok: true,
    slo: {
      id,
      name,
      targetMilli,
      version,
      sli: { kind: s.kind, checkIds: [...new Set(s.check_ids.map((c) => c.toLowerCase()))], thresholdMs: s.kind === 'latency' ? s.threshold_ms : null },
    },
  };
}

export interface SloPage {
  readonly reads: SloRead[];
  /** The id of the last row read when the page was full (more may follow), else null. */
  readonly next: string | null;
}

const NIL = '00000000-0000-0000-0000-000000000000';

/** The SLOs of the company by id after `after` (exclusive; the nil uuid for the first page), at most `limit`. */
export async function readSlos(query: Query, orgId: string, limit: number, after: string = NIL): Promise<SloPage> {
  const rows = await query(
    'SELECT id::text AS id, name, sli, target::text AS target, updated_at FROM slos WHERE org_id = $1 AND id > $2 ORDER BY id LIMIT $3',
    [orgId, after, limit],
  );
  const last = rows.at(-1)?.['id'];
  return { reads: rows.map(readSloRow), next: rows.length === limit && typeof last === 'string' ? last : null };
}

/** How many SLOs the company has. */
export async function countSlos(query: Query, orgId: string): Promise<number> {
  const n = (await query('SELECT count(*)::int AS n FROM slos WHERE org_id = $1', [orgId]))[0]?.['n'];
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Error('a count of an unexpected shape');
  return n;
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
 * Bad and total events of the SLI of each SLO over each look-back window of `windowsMs` that ends at `toMs` (a whole minute), as core
 * reads them (WindowCounts), in the order of `slos` and of `windowsMs`. At most two statements: one for the availability SLIs (minute
 * aggregate), one for the latency SLIs (raw results, each with its own threshold), each over the longest window.
 */
export async function sliCounts(query: Query, slos: readonly StoredSlo[], toMs: number, windowsMs: readonly number[]): Promise<WindowCounts[][]> {
  if (windowsMs.length === 0) return slos.map(() => []);
  const longest = Math.max(...windowsMs);
  if (!Number.isSafeInteger(toMs) || !windowsMs.every((ms) => Number.isSafeInteger(ms) && ms > 0) || longest > MAX_WINDOW_MS) {
    throw new RangeError('burn windows: bad input');
  }
  if (new Set(windowsMs).size !== windowsMs.length) throw new RangeError('burn windows: a window repeats');
  const out: WindowCounts[][] = slos.map(() => windowsMs.map((windowMs) => ({ windowMs, bad: 0, total: 0 })));
  for (const kind of ['availability', 'latency'] as const) {
    // (position of the SLO, check, threshold) for every check of every SLO of this kind
    const positions: number[] = [];
    const checks: string[] = [];
    const thresholds: number[] = [];
    slos.forEach((slo, i) => {
      if (slo.sli.kind !== kind) return;
      if (kind === 'latency' && (slo.sli.thresholdMs === null || !Number.isSafeInteger(slo.sli.thresholdMs) || slo.sli.thresholdMs < 1)) {
        throw new RangeError('a latency SLI without a threshold');
      }
      for (const check of slo.sli.checkIds) {
        positions.push(i + 1);
        checks.push(check);
        thresholds.push(slo.sli.thresholdMs ?? 0);
      }
    });
    if (positions.length === 0) continue;
    // $1 positions, $2 checks, $3 thresholds (latency) or unused, $4 the start of the longest window, $5 toMs, then the start of each window.
    const params: unknown[] = [positions, checks, thresholds, new Date(toMs - longest), new Date(toMs)];
    const starts = windowsMs.map((ms) => {
      params.push(new Date(toMs - ms));
      return `$${String(params.length)}`;
    });
    let sql: string;
    if (kind === 'availability') {
      const columns = starts.map(
        (at, k) =>
          `coalesce(sum(m.total - m.failed - m.no_data) FILTER (WHERE m.bucket >= ${at}), 0)::text AS good_${String(k)}, ` +
          `coalesce(sum(m.total - m.no_data) FILTER (WHERE m.bucket >= ${at}), 0)::text AS total_${String(k)}`,
      );
      sql = `SELECT s.i, ${columns.join(', ')}
               FROM (SELECT unnest($1::integer[]) AS i, unnest($2::uuid[]) AS check_id, unnest($3::integer[]) AS threshold) AS s
               JOIN check_results_1m_of_org AS m ON m.check_id = s.check_id AND m.bucket >= $4 AND m.bucket < $5
              GROUP BY s.i`;
    } else {
      const columns = starts.map(
        (at, k) =>
          `(count(*) FILTER (WHERE r.latency_ms < s.threshold AND r.time >= ${at}))::text AS good_${String(k)}, ` +
          `(count(r.latency_ms) FILTER (WHERE r.time >= ${at}))::text AS total_${String(k)}`,
      );
      sql = `SELECT s.i, ${columns.join(', ')}
               FROM (SELECT unnest($1::integer[]) AS i, unnest($2::uuid[]) AS check_id, unnest($3::integer[]) AS threshold) AS s
               JOIN check_results_of_org AS r ON r.check_id = s.check_id AND r.time >= $4 AND r.time < $5
              GROUP BY s.i`;
    }
    for (const row of await query(sql, params)) {
      const i = row['i'];
      if (typeof i !== 'number' || !Number.isSafeInteger(i) || slos[i - 1]?.sli.kind !== kind) throw new Error('counts of no SLO');
      out[i - 1] = windowsMs.map((windowMs, k) => {
        const good = toCount(row[`good_${String(k)}`]);
        const total = toCount(row[`total_${String(k)}`]);
        if (good > total) throw new Error('more good events than events');
        return { windowMs, bad: total - good, total };
      });
    }
  }
  return out;
}
