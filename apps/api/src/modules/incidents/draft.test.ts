import { describe, expect, it } from 'vitest';
import { Postmortem } from '@dozor/contracts/incidents';
import { createFakeProvider, type Prompt } from '@dozor/contracts/incidents/ai';
import { aiUnavailable, DRAFT_CAPS, draftAudit, draftTooSoon, draftView, runDraft } from './draft.ts';

const ID = '01890000-0000-7000-8000-000000000001';
const INC = '01890000-0000-7000-8000-000000000002';
const prompt: Prompt = { system: 's', user: 'u', maxTokens: 10 };
const draft = { summary: 'S', impact: '', root_cause: 'R', resolution: '', lessons: 'L', tasks: ['t1'] };

describe('draft view and audit', () => {
  it('is a contract Postmortem with status draft, empty sections left out', () => {
    const view = draftView(ID, INC, draft, new Date('2026-12-23T10:00:00.000Z'));
    expect(Postmortem.parse(view)).toEqual({ id: ID, incident_id: INC, status: 'draft', body: { summary: 'S', root_cause: 'R', lessons: 'L' }, tasks: [{ title: 't1', owner_id: null, done: false }], updated_at: '2026-12-23T10:00:00.000Z' });
  });
  it('audits sizes, never the text', () => {
    const audit = draftAudit({ ...draft, summary: 'SECRET TEXT' });
    expect(JSON.stringify(audit)).not.toContain('SECRET');
    expect(audit).toEqual({ ai_postmortem_draft: 'built', section_lengths: { summary: 11, impact: 0, root_cause: 1, resolution: 0, lessons: 1 }, tasks: 1 });
  });
});

describe('runDraft', () => {
  it('reads the answer of the model', async () => {
    const out = await runDraft(createFakeProvider(() => JSON.stringify(draft)), { prompt }, new AbortController().signal);
    expect(out).toEqual({ kind: 'draft', draft });
  });
  it('an answer that is no draft, or an aborted call, is a failure by kind', async () => {
    expect(await runDraft(createFakeProvider(() => 'sorry'), { prompt }, new AbortController().signal)).toEqual({ kind: 'failed', reason: 'invalid_answer' });
    const aborted = new AbortController();
    aborted.abort();
    expect(await runDraft(createFakeProvider(), { prompt }, aborted.signal)).toEqual({ kind: 'failed', reason: 'timeout' });
  });
});

describe('refusals', () => {
  it('AI off is 409 ai_unavailable with a message naming the reason; too soon is 429 with Retry-After', () => {
    expect(aiUnavailable('company_off')).toMatchObject({ code: 'ai_unavailable', status: 409 });
    expect(aiUnavailable('company_off').message).toMatch(/company/);
    expect(aiUnavailable('not_configured')).toMatchObject({ code: 'ai_unavailable', status: 409 });
    expect(aiUnavailable('not_configured').message).toMatch(/region/);
    expect(draftTooSoon(60_000)).toMatchObject({ code: 'rate_limited', status: 429, headers: { 'retry-after': '60' } });
  });
  it('the call of the model ends before the slot of the pipeline gives up on it', () => {
    expect(DRAFT_CAPS.timeoutMs).toBeGreaterThan(45_000);
    expect(DRAFT_CAPS.timeoutMs).toBeLessThanOrEqual(60_000);
  });
});
