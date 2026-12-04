import { z } from 'zod';
import { ClockTime, IanaTimeZone, NONE, USER, defineEndpoint, obj, text, type Mode } from '../common/index.ts';

/** `{enabled, time, timezone, sections[]}`; the section names are not fixed by the spec. */
export const Digest = (m: Mode) =>
  obj(m, {
    enabled: z.boolean(),
    time: ClockTime,
    timezone: IanaTimeZone,
    sections: z.array(text(50, 1)).max(20),
  });
export const DigestRequest = Digest('req');
export const DigestResponse = Digest('res');

/** Daily digest settings */
export const digestGet = defineEndpoint({ ...NONE, id: 'digest.get', action: 'view', method: 'GET', path: '/api/v1/digest', auth: USER, response: DigestResponse, summary: 'Daily digest settings' });

/** Replace the digest settings */
// minRole 'admin' of this endpoint is provisional: a product question for the owner (Q-54), not decided here.
export const digestPut = defineEndpoint({ ...NONE, id: 'digest.put', action: 'org.settings', minRole: 'admin', method: 'PUT', path: '/api/v1/digest', auth: USER, body: DigestRequest, response: DigestResponse, summary: 'Replace the digest settings' });

export const endpoints = [digestGet, digestPut] as const;
