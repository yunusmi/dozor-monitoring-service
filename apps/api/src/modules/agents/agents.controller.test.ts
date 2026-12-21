// The write of an agent's environments that the database refuses (T-238): 23503 agents_env_refs of the trigger check_env_refs (an
// unknown, repeated or archived environment, migration 0003-95) is the client error of the check before it, not the generic 409.
import type { agentsCreate } from '@dozor/contracts/agents';
import { DbError } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { ApiError, type Logger, type RequestContext } from '../../app/index.ts';
import { AGENT_ENV_REFS, AgentsController, discoveryOf, installOf, unknownEnvOf } from './agents.controller.ts';
import { installCommands } from './install.ts';
import type { AgentParams } from './params.ts';
import type { AgentRegistry } from './registry.ts';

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

  it('a list the rule refuses is 400 validation_failed on discovery, never a 500', () => {
    for (const cidrs of [['8.8.8.0/24'], ['10.0.0.0/16'], [], Array.from({ length: 99 }, (_, i) => `172.16.0.${String(i)}/32`)]) {
      let thrown: unknown;
      try {
        installOf('ru', { name: 'a', discovery: { cidrs } }, settings);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, cidrs.join(',').slice(0, 40)).toBeInstanceOf(ApiError);
      expect(thrown).toMatchObject({ code: 'validation_failed', status: 400, field: 'discovery' });
    }
  });
});

// POST /agents through the controller method over fake models: what is written and audited.
describe('AgentsController.create with the discovery consent (T-412)', () => {
  const ORG = '01900000-0000-7000-8000-0000000000f1';
  const ENV = '01900000-0000-7000-8000-0000000000e1';
  const AGENT = '01900000-0000-7000-8000-0000000000a1';

  function harness(body: { name: string; env_ids: string[]; discovery?: { cidrs: string[] } }) {
    const created: unknown[] = [];
    const audited: { objectType: string; objectId?: string; after?: unknown }[] = [];
    const models = {
      Org: { findOne: () => Promise.resolve({ id: ORG, region: 'ru' }) },
      Agent: {
        count: () => Promise.resolve(0),
        create: (values: { name: string }) => {
          created.push(values);
          return Promise.resolve({ id: AGENT, name: values.name });
        },
      },
      Environment: { findAll: () => Promise.resolve([{ id: ENV, archivedAt: null }]) },
    };
    const tenant = { orgId: ORG, models, transaction: { LOCK: { NO_KEY_UPDATE: 'NO KEY UPDATE', SHARE: 'SHARE' } }, savepoint: <T>(fn: () => Promise<T>) => fn() };
    const ctx = {
      tenant,
      body,
      audit: {
        record: (entry: { objectType: string; objectId?: string; after?: unknown }) => {
          audited.push(entry);
          return Promise.resolve();
        },
      },
    } as unknown as RequestContext<typeof agentsCreate>;
    const controller = new AgentsController(SETTINGS, {} as unknown as AgentRegistry, {} as unknown as AgentParams, {} as unknown as Logger);
    return { run: () => controller.create(ctx), created, audited };
  }
  const SETTINGS = { image: 'r.example/agent:1.2.3', download: 'u' };

  it('the audit after carries the consent: the networks, or null without one', async () => {
    const withConsent = harness({ name: 'acme-dc-1', env_ids: [ENV], discovery: { cidrs: ['10.0.4.0/24', '172.16.4.0/30'] } });
    const answer = (await withConsent.run()) as { install: { docker: string } };
    expect(withConsent.created).toHaveLength(1);
    expect(withConsent.audited).toEqual([{ objectType: 'agent', objectId: AGENT, after: { id: AGENT, name: 'acme-dc-1', env_ids: [ENV], discovery: ['10.0.4.0/24', '172.16.4.0/30'] } }]);
    expect(answer.install.docker).toContain('-e DOZOR_DISCOVERY_CIDRS=10.0.4.0/24,172.16.4.0/30 \\');

    const without = harness({ name: 'acme-dc-2', env_ids: [ENV] });
    await without.run();
    expect(without.audited[0]?.after).toEqual({ id: AGENT, name: 'acme-dc-2', env_ids: [ENV], discovery: null });
  });

  it('a refused list is 400 on discovery with no agent row and no audit', async () => {
    for (const cidrs of [['8.8.8.0/24'], Array.from({ length: 99 }, (_, i) => `172.16.0.${String(i)}/32`)]) {
      const h = harness({ name: 'acme-dc-1', env_ids: [ENV], discovery: { cidrs } });
      await expect(h.run()).rejects.toMatchObject({ code: 'validation_failed', status: 400, field: 'discovery' });
      expect(h.created).toEqual([]);
      expect(h.audited).toEqual([]);
    }
  });
});
