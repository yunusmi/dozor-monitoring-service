// POST /checks/{id}/run (T-253): the answer from the agents' outcomes and the rate limits of the route.
import { randomUUID } from 'node:crypto';
import { RunNowResponse } from '@dozor/contracts/checks';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/index.ts';
import type { CommandOutcome } from '../agents/commands.ts';
import { RUN_NOW_CAPS, RUN_NOW_LIMITS, RUN_NOW_RETRY_S, RunNowGate, runNowAnswer, runNowTimedOut } from './run-now.ts';

const A = randomUUID();
const B = randomUUID();

function refusal(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('no refusal');
}

describe('runNowAnswer', () => {
  it('202 with every agent when one got it, matching the contract', () => {
    const answer = runNowAnswer([
      { agent_id: A, outcome: 'not_connected' },
      { agent_id: B, outcome: 'sent' },
    ]);
    expect(answer).toEqual({ runs: [{ agent_id: A, outcome: 'not_connected' }, { agent_id: B, outcome: 'sent' }] });
    expect(RunNowResponse.safeParse(answer).success).toBe(true);
  });

  it('none sent: unreachable is 503, busy or rate limited 429 with Retry-After, the rest 409 invalid_state', () => {
    const cases: [CommandOutcome[], string, number][] = [
      [['unreachable'], 'unavailable', 503],
      [['busy', 'unreachable'], 'unavailable', 503],
      [['busy'], 'rate_limited', 429],
      [['not_connected', 'rate_limited'], 'rate_limited', 429],
      [['not_connected'], 'invalid_state', 409],
      [['not_assigned'], 'invalid_state', 409],
      [['sync_too_large'], 'invalid_state', 409],
      [['not_assigned', 'not_connected'], 'invalid_state', 409],
    ];
    for (const [outcomes, code, status] of cases) {
      const error = refusal(() => runNowAnswer(outcomes.map((outcome) => ({ agent_id: A, outcome }))));
      expect([error.code, error.status], outcomes.join(',')).toEqual([code, status]);
      if (code === 'rate_limited') expect(error.headers['retry-after']).toBe(String(RUN_NOW_RETRY_S));
    }
  });

  it('the message of a 409 says why the first agent did not get it', () => {
    expect(refusal(() => runNowAnswer([{ agent_id: A, outcome: 'not_connected' }])).message).toMatch(/not connected/);
    expect(refusal(() => runNowAnswer([{ agent_id: A, outcome: 'not_assigned' }])).message).toMatch(/does not run this check/);
    expect(refusal(() => runNowAnswer([{ agent_id: A, outcome: 'sync_too_large' }])).message).toMatch(/too large/);
  });

  it('a step that timed out is 503', () => {
    expect(refusal(() => runNowTimedOut()).code).toBe('unavailable');
  });

  it('the caps wait longer than the relay', () => {
    expect(RUN_NOW_CAPS.timeoutMs).toBeGreaterThan(5_000);
  });
});

describe('RunNowGate', () => {
  it('per caller: the limit passes, one more is 429 with Retry-After until the window ends', () => {
    const gate = new RunNowGate({ perCaller: { limit: 2, windowMs: 60_000 }, perCompany: { limit: 100, windowMs: 60_000 } });
    gate.check('user:1', 'org', 0);
    gate.check('user:1', 'org', 1);
    const error = refusal(() => gate.check('user:1', 'org', 2));
    expect([error.code, error.headers['retry-after']]).toEqual(['rate_limited', '60']);
    // Another person is not held back; the window ends exactly at windowMs.
    gate.check('user:2', 'org', 3);
    gate.check('user:1', 'org', 60_000);
  });

  it('per company: the people of one company share it, another company does not', () => {
    const gate = new RunNowGate({ perCaller: { limit: 100, windowMs: 60_000 }, perCompany: { limit: 2, windowMs: 60_000 } });
    gate.check('user:1', 'org-a', 0);
    gate.check('user:2', 'org-a', 0);
    expect(refusal(() => gate.check('user:3', 'org-a', 0)).code).toBe('rate_limited');
    gate.check('user:3', 'org-b', 0);
  });

  it('the interim defaults', () => {
    expect(RUN_NOW_LIMITS).toEqual({ perCaller: { limit: 10, windowMs: 60_000 }, perCompany: { limit: 60, windowMs: 60_000 } });
    const gate = new RunNowGate();
    for (let i = 0; i < 10; i += 1) gate.check('user:1', 'org', 0);
    expect(refusal(() => gate.check('user:1', 'org', 0)).code).toBe('rate_limited');
  });
});

describe('wiring', () => {
  it('the agents module is global and the routes of both modules are bound once (no import of the agents module by checks)', async () => {
    const { apiModule: agents } = await import('../agents/module.ts');
    const { apiModule: checks } = await import('./module.ts');
    const { collectRoutes } = await import('../../app/bootstrap.ts');
    expect(Reflect.getMetadata('__module:global__', agents.module)).toBe(true);
    const ids = collectRoutes([agents, checks]).map((route) => route.endpoint.id);
    expect(ids.filter((id) => id === 'checks.runNow')).toHaveLength(1);
    expect(ids.filter((id) => id === 'agents.list')).toHaveLength(1);
  });
});
