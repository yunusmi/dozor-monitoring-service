// The places of a page (T-274): confirmed, not stopped subscribers of every channel (email, telegram, webhook) hold one each.
import type { TenantScope } from '@dozor/database/client';
import { type ApiModels, FoundationError } from '../../app/index.ts';
import { int } from './rows.ts';

/**
 * The subscribers of a page that hold a place: confirmed and not stopped (counted up to `cap`: the answer is only compared with it).
 * Unconfirmed requests hold none (review T-274 I-1): a pending row of an address must not change what a request of another one gets,
 * and requests nobody confirms must not fill a page. Call with the page locked (NO KEY UPDATE).
 */
export async function placesHeld(query: TenantScope<ApiModels>['query'], orgId: string, pageId: string, cap: number): Promise<number> {
  const [row] = await query(
    `SELECT count(*)::int AS held FROM (
       SELECT 1 FROM subscribers WHERE org_id = $1 AND page_id = $2 AND unsubscribed_at IS NULL AND confirmed_at IS NOT NULL LIMIT $3
     ) AS places`,
    [orgId, pageId, cap],
  );
  if (row === undefined) throw new FoundationError('a count has a row');
  return int(row, 'held');
}
