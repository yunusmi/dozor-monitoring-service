import { describe, expect, it } from 'vitest';
import type { RunJob } from '../jobs/job.ts';
import { runKey } from '../schedule/slots.ts';
import { toRow } from './writer.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const job: RunJob = {
  v: 1,
  key: runKey(ORG, CHECK, ENV, 'msk', 1_000_000),
  orgId: ORG,
  checkId: CHECK,
  envId: ENV,
  location: 'msk',
  kind: 'tcp',
  slotAt: 1_000_000,
  expiresAt: 1_030_000,
  timeoutMs: 5_000,
};
const at = new Date(1_000_100);

describe('toRow', () => {
  it('keeps the location and the round of the job', () => {
    expect(
      toRow(job, { outcome: 'fail', latencyMs: 5000, status: null, error: 'timeout 5000 ms', payload: { phase: 'connect' } }, at),
    ).toEqual({
      time: at,
      checkId: CHECK,
      envId: ENV,
      location: 'msk',
      roundAt: new Date(1_000_000),
      outcome: 'fail',
      latencyMs: 5000,
      status: null,
      error: 'timeout 5000 ms',
      payload: { phase: 'connect' },
    });
  });

  it('bounds what the table would refuse instead of failing the job for ever', () => {
    const row = toRow(
      job,
      { outcome: 'ok', latencyMs: 1e9, status: 1.5, error: '😀'.repeat(1500), payload: { big: 'x'.repeat(50_000) } },
      at,
    );
    expect(row.latencyMs).toBe(600_000);
    expect(row.status).toBeNull();
    expect([...(row.error ?? '')]).toHaveLength(1000);
    expect(row.payload).toBeNull();
    expect(toRow(job, { outcome: 'ok', latencyMs: -3, status: 200, error: null, payload: null }, at).latencyMs).toBe(0);
    expect(
      toRow(job, { outcome: 'ok', latencyMs: Number.NaN, status: 200, error: null, payload: null }, at).latencyMs,
    ).toBeNull();
  });
});
