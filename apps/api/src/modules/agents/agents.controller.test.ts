// The write of an agent's environments that the database refuses (T-238): 23503 agents_env_refs of the trigger check_env_refs (an
// unknown, repeated or archived environment, migration 0003-95) is the client error of the check before it, not the generic 409.
import { DbError } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/index.ts';
import { AGENT_ENV_REFS, discoveryOf, installOf, unknownEnvOf } from './agents.controller.ts';
import { installCommands } from './install.ts';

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

describe('the discovery consent of POST /agents reaches the install commands (T-412)', () => {
  const settings = { image: 'r.example/agent:1.2.3', download: 'u' };
  it('no consent: discovery off, nothing to audit', () => {
    const body: { name: string; discovery?: { cidrs: string[] } } = { name: 'acme-dc-1' };
    expect(discoveryOf(body)).toBeNull();
    for (const text of Object.values(installOf('ru', body, settings))) expect(text).not.toMatch(/discovery/i);
  });

  it('a consent: the networks given and only those, in every way; the audit gets a copy', () => {
    const cidrs = ['10.0.4.0/24'];
    const body = { name: 'acme-dc-1', discovery: { cidrs } };
    const audited = discoveryOf(body);
    expect(audited).toEqual(['10.0.4.0/24']);
    expect(audited).not.toBe(cidrs);
    const install = installOf('eu', body, settings);
    expect(install.docker).toContain('-e DOZOR_DISCOVERY=consent \\\n  -e DOZOR_DISCOVERY_CIDRS=10.0.4.0/24 \\');
    expect(install.helm).toContain("--set discovery.consent=true \\\n  --set 'discovery.cidrs={10.0.4.0/24}' \\");
    expect(install.binary).toContain('DOZOR_DISCOVERY=consent DOZOR_DISCOVERY_CIDRS=10.0.4.0/24 AGENT_NAME=acme-dc-1');
    expect(install).toEqual(installCommands('eu', 'acme-dc-1', settings, ['10.0.4.0/24']));
  });

  it('a list the contract refuses throws before anything is answered', () => {
    expect(() => installOf('ru', { name: 'a', discovery: { cidrs: ['8.8.8.0/24'] } }, settings)).toThrow(RangeError);
  });
});
