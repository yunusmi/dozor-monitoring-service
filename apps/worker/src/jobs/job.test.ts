import { describe, expect, it } from 'vitest';
import { runKey } from '../schedule/slots.ts';
import { decodeJob, encodeJob, type RunJob } from './job.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-000000000003';

const job: RunJob = {
  v: 1,
  key: runKey(ORG, CHECK, ENV, 'fra', 1_000_000),
  orgId: ORG,
  checkId: CHECK,
  envId: ENV,
  location: 'fra',
  kind: 'http',
  slotAt: 1_000_000,
  expiresAt: 1_030_000,
  timeoutMs: 5_000,
};

describe('run job', () => {
  it('round-trips', () => {
    expect(decodeJob(encodeJob(job))).toEqual(job);
  });

  it('refuses a body that is not a job', () => {
    for (const body of ['', 'null', '{', '[]', JSON.stringify({ ...job, v: 2 }), JSON.stringify({ ...job, extra: 1 })]) {
      expect(decodeJob(Buffer.from(body))).toBeNull();
    }
    expect(decodeJob(Buffer.from(JSON.stringify({ ...job, location: 'agent' })))).toBeNull();
    expect(decodeJob(Buffer.from(JSON.stringify({ ...job, orgId: 'not-a-uuid' })))).toBeNull();
    expect(decodeJob(Buffer.alloc(5000, 0x20))).toBeNull();
  });

  it('refuses a key that does not belong to the job (a copy cannot be disguised as another slot)', () => {
    expect(decodeJob(Buffer.from(JSON.stringify({ ...job, slotAt: 1_000_001 })))).toBeNull();
    expect(decodeJob(Buffer.from(JSON.stringify({ ...job, key: 'x' })))).toBeNull();
  });

  it('refuses an expiry before the slot', () => {
    expect(decodeJob(Buffer.from(JSON.stringify({ ...job, expiresAt: job.slotAt })))).toBeNull();
    expect(() => encodeJob({ ...job, expiresAt: 0 })).toThrow();
  });
});
