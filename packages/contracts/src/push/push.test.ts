// The company of a push (T-415): the id of the company the page belongs to, so an app acting with its session names that company.
import { describe, expect, it } from 'vitest';
import { ApnsPayload, FcmDataMessage, PushData } from './index.ts';

const ID = '0190a5b2-0000-7000-8000-000000000001';
const ORG = '0190a5b2-0000-7000-8000-0000000000bb';
const data = { incident_id: ID, number: '147', severity: 'critical', title: 'API down', env_id: ID, action_token: 'one-time-token' };

describe('PushData.org_id', () => {
  it('is a company id, nothing else (no name)', () => {
    expect(PushData.parse({ ...data, org_id: ORG }).org_id).toBe(ORG);
    for (const bad of ['', 'Acme Corp', 'not-a-uuid', `${ORG} `, ` ${ORG}`, `${ORG}\n`, ORG.replaceAll('-', ''), 42, null, { id: ORG }]) {
      expect(PushData.safeParse({ ...data, org_id: bad }).success).toBe(false);
    }
  });

  it('is additive: a push of before T-415 without it still parses', () => {
    expect(PushData.parse(data)).not.toHaveProperty('org_id');
  });

  it('travels in the APNs `dozor` part and in the FCM data, also of a page without an incident', () => {
    const apns = { aps: { alert: { title: 'API down', body: 'INC-147' }, 'interruption-level': 'critical' }, dozor: { ...data, org_id: ORG } };
    expect(ApnsPayload.parse(apns).dozor?.org_id).toBe(ORG);
    expect(FcmDataMessage.parse({ data: { ...data, org_id: ORG } }).data.org_id).toBe(ORG);
    const notice = { severity: 'critical', event: 'round_invalid', alert_title: 't', alert_body: 'b', org_id: ORG };
    expect(FcmDataMessage.parse({ data: notice }).data.org_id).toBe(ORG);
    expect(FcmDataMessage.safeParse({ data: { ...notice, org_id: 'acme' } }).success).toBe(false);
  });
});
