// The recipient of a push (T-314): the user id of the person paged, so the app can refuse a page addressed to another account (T-317).
import { describe, expect, it } from 'vitest';
import { ApnsPayload, FcmDataMessage, PushData } from './index.ts';

const ID = '0190a5b2-0000-7000-8000-000000000001';
const USER = '0190a5b2-0000-7000-8000-0000000000aa';
const data = { incident_id: ID, number: '147', severity: 'critical', title: 'API down', env_id: ID, action_token: 'one-time-token' };

describe('PushData.recipient', () => {
  it('is a user id', () => {
    expect(PushData.parse({ ...data, recipient: USER }).recipient).toBe(USER);
    for (const bad of ['', 'not-a-uuid', `${USER} `, 42, null]) expect(PushData.safeParse({ ...data, recipient: bad }).success).toBe(false);
  });

  it('is additive: a push of before T-314 without it still parses', () => {
    const parsed = PushData.parse(data);
    expect(parsed).not.toHaveProperty('recipient');
  });

  it('travels in the APNs `dozor` part and in the FCM data, also of a page without an incident', () => {
    const apns = { aps: { alert: { title: 'API down', body: 'INC-147' }, 'interruption-level': 'critical' }, dozor: { ...data, recipient: USER } };
    expect(ApnsPayload.parse(apns).dozor?.recipient).toBe(USER);
    expect(FcmDataMessage.parse({ data: { ...data, recipient: USER } }).data.recipient).toBe(USER);
    const notice = { severity: 'critical', event: 'round_invalid', alert_title: 't', alert_body: 'b', recipient: USER };
    expect(FcmDataMessage.parse({ data: notice }).data.recipient).toBe(USER);
    expect(FcmDataMessage.safeParse({ data: { ...notice, recipient: 'someone' } }).success).toBe(false);
  });
});
