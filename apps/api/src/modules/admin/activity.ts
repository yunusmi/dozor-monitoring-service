import { AuditResponse } from '@dozor/contracts/admin';
import type { OperatorApiScope } from '../../app/index.ts';

export function predecessor(orgId: string): string | null {
  // stats_companies returns ascending UUIDs after an exclusive cursor. Seek to the one possible row
  // without paging through unrelated companies. A gap must never return the following company's usage.
  const value = BigInt('0x' + orgId.replaceAll('-', ''));
  return value === 0n ? null : (value - 1n).toString(16).padStart(32, '0')
    .replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}

// Use only the operator's public aggregates, never the tenant tables. Batch distinct IDs in one round trip.
export async function companyLabels<T extends { org_id: string | null }>(scope: OperatorApiScope, items: readonly T[], now: Date) {
  const ids = [...new Set(items.map((item) => item.org_id).filter((id) => id !== null))];
  const labels = !ids.length ? [] : await scope.query(
    `SELECT s.org_id, s.name, s.slug
       FROM (SELECT unnest($1::uuid[]) AS id, unnest($2::uuid[]) AS prev) AS wanted
       CROSS JOIN LATERAL public.stats_companies('all', $3, wanted.prev, 1) s
      WHERE s.org_id = wanted.id`,
    [ids, ids.map(predecessor), now.toISOString()],
  );
  const byId = new Map(labels.map((row) => [row['org_id'], row]));
  return items.map((item) => {
    const label = byId.get(item.org_id);
    const name = label?.['name'];
    const slug = label?.['slug'];
    return { ...item, name: typeof name === 'string' ? name : null, slug: typeof slug === 'string' ? slug : null };
  });
}

// Keep the timestamp comparison in PostgreSQL so the cursor preserves sub-millisecond precision.
export async function readAudit(scope: OperatorApiScope, cursor: string | null, limit: number) {
  const rows = await scope.query(
    `SELECT a.id, a.at, a.operator_id, o.name AS operator_name, a.action, a.object_type, a.object_id, a.org_id
       FROM public.operator_audit_log a JOIN public.operators o ON o.id = a.operator_id
      WHERE $1::uuid IS NULL OR (a.at, a.id) < (SELECT at, id FROM public.operator_audit_log WHERE id = $1)
      ORDER BY a.at DESC, a.id DESC LIMIT $2`,
    [cursor, limit + 1],
  );
  const items = rows.slice(0, limit).map((row) => ({ ...row, at: row['at'] instanceof Date ? row['at'].toISOString() : row['at'] }));
  return AuditResponse.parse({ items, next_cursor: rows.length > limit ? rows[limit - 1]?.['id'] : null });
}
