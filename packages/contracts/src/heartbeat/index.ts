import { z } from 'zod';
import { HeartbeatToken, NONE, PATH_TOKEN, defineEndpoint } from '../common/index.ts';

export const HeartbeatParams = z.strictObject({ token: HeartbeatToken });
export const HeartbeatAck = z.object({ ok: z.literal(true) });

// Paths exactly as API.md (open question Q-05: BUSINESS_LOGIC and screen X5 say /hb/{token}).
// A ping changes the state of a check, not company data: no audit entry, and a retry is harmless by itself.

/** The job is alive */
export const heartbeatPing = defineEndpoint({
  ...NONE,
  id: 'heartbeat.ping',
  audited: false,
  method: 'POST',
  path: '/api/v1/heartbeat/{token}',
  auth: PATH_TOKEN,
  params: HeartbeatParams,
  response: HeartbeatAck,
  status: 200,
  summary: 'The job is alive',
});
/** The job started */
export const heartbeatStart = defineEndpoint({
  ...NONE,
  id: 'heartbeat.start',
  audited: false,
  method: 'POST',
  path: '/api/v1/heartbeat/{token}/start',
  auth: PATH_TOKEN,
  params: HeartbeatParams,
  response: HeartbeatAck,
  status: 200,
  summary: 'The job started',
});
/** The job finished */
export const heartbeatFinish = defineEndpoint({
  ...NONE,
  id: 'heartbeat.finish',
  audited: false,
  method: 'POST',
  path: '/api/v1/heartbeat/{token}/finish',
  auth: PATH_TOKEN,
  params: HeartbeatParams,
  response: HeartbeatAck,
  status: 200,
  summary: 'The job finished',
});
/** The job failed */
export const heartbeatFail = defineEndpoint({
  ...NONE,
  id: 'heartbeat.fail',
  audited: false,
  method: 'POST',
  path: '/api/v1/heartbeat/{token}/fail',
  auth: PATH_TOKEN,
  params: HeartbeatParams,
  response: HeartbeatAck,
  status: 200,
  summary: 'The job failed',
});

export const endpoints = [heartbeatPing, heartbeatStart, heartbeatFinish, heartbeatFail] as const;
