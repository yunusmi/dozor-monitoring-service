// A stored domain as the contract shows it, and as the audit log keeps it (without the challenge: it is in the instructions anyway,
// and the log needs only what changed).
import type { z } from 'zod';
import { instructionsOf } from './challenge.ts';
import type { Domain } from './descriptors.ts';
import type { StoredDomain } from './store.ts';

export function domainView(row: StoredDomain): z.input<typeof Domain> {
  return {
    id: row.id,
    domain: row.domain,
    method: row.method,
    verified: row.verifiedAt !== null,
    verified_at: row.verifiedAt?.toISOString() ?? null,
    last_checked_at: row.lastCheckedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    instructions: instructionsOf(row.domain, row.method, row.challenge),
  };
}

export function domainAudit(row: StoredDomain): Record<string, unknown> {
  return {
    id: row.id,
    domain: row.domain,
    method: row.method,
    verified_at: row.verifiedAt?.toISOString() ?? null,
    last_checked_at: row.lastCheckedAt?.toISOString() ?? null,
  };
}
