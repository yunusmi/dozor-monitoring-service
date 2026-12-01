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

export const endpoints = [
  defineEndpoint({ ...NONE, id: 'digest.get', method: 'GET', path: '/api/v1/digest', auth: USER, response: DigestResponse, summary: 'Daily digest settings' }),
  defineEndpoint({ ...NONE, id: 'digest.put', method: 'PUT', path: '/api/v1/digest', auth: USER, body: DigestRequest, response: DigestResponse, summary: 'Replace the digest settings' }),
] as const;
