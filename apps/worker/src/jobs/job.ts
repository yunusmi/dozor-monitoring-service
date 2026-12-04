// The message the scheduler publishes for one run: one check, environment and cloud location in one slot. It carries keys and limits
// only, never the configuration of the check: the runner (T-171) reads that in the scope of the company, so a message in the broker
// holds no address, header or secret.
import { CLOUD_REGIONS } from '@dozor/contracts/common';
import { z } from 'zod';
import { runKey } from '../schedule/slots.ts';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const epochMs = z.number().int().min(0).max(8.64e15);

export const CHECK_KINDS = ['http', 'ssl', 'dns', 'tcp', 'postgres', 'redis', 'rabbitmq', 'kafka', 'k8s', 'node'] as const;

export const RunJobSchema = z
  .strictObject({
    v: z.literal(1),
    key: z.string().max(200),
    orgId: uuid,
    checkId: uuid,
    envId: uuid,
    location: z.enum(CLOUD_REGIONS),
    kind: z.enum(CHECK_KINDS),
    slotAt: epochMs,
    expiresAt: epochMs,
    timeoutMs: z.number().int().min(1).max(600_000),
  })
  .refine((job) => job.key === runKey(job.orgId, job.checkId, job.envId, job.location, job.slotAt), {
    message: 'key does not match',
  })
  .refine((job) => job.expiresAt > job.slotAt, { message: 'expiresAt must follow slotAt' });

export type RunJob = z.infer<typeof RunJobSchema>;

/** At most this many bytes per message: a job is a few hundred bytes, anything larger is not ours. */
export const MAX_JOB_BYTES = 4096;

export function encodeJob(job: RunJob): Buffer {
  return Buffer.from(JSON.stringify(RunJobSchema.parse(job)), 'utf8');
}

/** The job of a message body, or null when the body is not a valid job (the consumer dead-letters it without reading further). */
export function decodeJob(body: Buffer): RunJob | null {
  if (body.length > MAX_JOB_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  const parsed = RunJobSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
