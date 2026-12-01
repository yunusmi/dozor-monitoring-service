import { z } from 'zod';
import { HeartbeatToken, NONE, PATH_TOKEN, defineEndpoint } from '../common/index.ts';

export const HeartbeatParams = z.strictObject({ token: HeartbeatToken });
export const HeartbeatAck = z.object({ ok: z.literal(true) });

const hb = (id: string, path: string, summary: string) =>
  defineEndpoint({ ...NONE, id, method: 'POST', path, auth: PATH_TOKEN, params: HeartbeatParams, response: HeartbeatAck, status: 200, summary });

// Paths exactly as API.md (open question Q-05: BUSINESS_LOGIC and screen X5 say /hb/{token}).
export const endpoints = [
  hb('heartbeat.ping', '/api/v1/heartbeat/{token}', 'The job is alive'),
  hb('heartbeat.start', '/api/v1/heartbeat/{token}/start', 'The job started'),
  hb('heartbeat.finish', '/api/v1/heartbeat/{token}/finish', 'The job finished'),
  hb('heartbeat.fail', '/api/v1/heartbeat/{token}/fail', 'The job failed'),
] as const;
