// The write of an agent's environments that the database refuses (T-238): 23503 agents_env_refs of the trigger check_env_refs (an
// unknown, repeated or archived environment, migration 0003-95) is the client error of the check before it, not the generic 409.
import { DbError } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/index.ts';
import { AGENT_ENV_REFS, unknownEnvOf } from './agents.controller.ts';

describe('unknownEnvOf', () => {
  it('maps agents_env_refs to 400 validation_failed on env_ids, as the check before the write answers', () => {
    const mapped = unknownEnvOf(new DbError('foreign_key_violation', { constraint: AGENT_ENV_REFS, sqlState: '23503' }));
    expect(mapped).toBeInstanceOf(ApiError);
    expect(mapped).toMatchObject({ code: 'validation_failed', status: 400, field: 'env_ids' });
    expect(AGENT_ENV_REFS).toBe('agents_env_refs');
  });

  it('lets every other error through unchanged', () => {
    const others = [
      new DbError('foreign_key_violation', { constraint: 'agents_org_id_fkey' }),
      new DbError('foreign_key_violation'),
      new DbError('unique_violation', { constraint: AGENT_ENV_REFS }),
      new DbError('check_violation', { constraint: 'invites_env_scope_narrow' }),
      new Error('agents_env_refs'),
      undefined,
    ];
    for (const error of others) expect(unknownEnvOf(error)).toBe(error);
  });
});
