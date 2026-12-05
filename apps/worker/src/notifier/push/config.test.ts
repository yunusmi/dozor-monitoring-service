import { describe, expect, it } from 'vitest';
import { memoryLogger } from '../core/fakes.test-support.ts';
import { pushConfigFromEnv, PushConfigError } from './config.ts';
import { createPushChannel, logPushStart } from './index.ts';
import { ec, rsa } from './keys.test-support.ts';

const EC_PEM = ec.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const RSA_PEM = rsa.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const APNS = { APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456', APNS_BUNDLE_ID: 'dev.dozor.app', APNS_PRIVATE_KEY: EC_PEM };
const ACCOUNT = {
  type: 'service_account',
  project_id: 'dozor-test',
  private_key_id: '0123abcd',
  private_key: RSA_PEM,
  client_email: 'push@dozor-test.iam.gserviceaccount.com',
  token_uri: 'https://oauth2.googleapis.com/token',
};
const FCM = { FCM_SERVICE_ACCOUNT: JSON.stringify(ACCOUNT) };

function errorOf(env: Record<string, string>): string {
  try {
    pushConfigFromEnv(env);
  } catch (error) {
    expect(error).toBeInstanceOf(PushConfigError);
    return (error as Error).message;
  }
  return '';
}

describe('pushConfigFromEnv (PROVISIONAL Q-17, Q-24)', () => {
  it('no credentials: both providers off, the start line says so and names the variables', () => {
    const config = pushConfigFromEnv({});
    expect(config).toEqual({ apns: null, fcm: null });
    const logger = memoryLogger();
    logPushStart(config, logger);
    expect(logger.lines).toEqual([
      {
        level: 'warn',
        event: 'notifier.push_off',
        fields: expect.objectContaining({ apns: 'off', fcm: 'off', apnsVars: ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_BUNDLE_ID', 'APNS_PRIVATE_KEY'], fcmVars: ['FCM_SERVICE_ACCOUNT'] }) as unknown,
      },
    ]);
    expect(createPushChannel(config, { app: { tenant: () => Promise.reject(new Error('unused')) }, logger })).toBeNull();
  });

  it('all credentials: both on, and the start line carries no key, id or address', () => {
    const config = pushConfigFromEnv({ ...APNS, ...FCM, APNS_ENVIRONMENT: 'sandbox' });
    expect(config.apns).toMatchObject({ keyId: 'KEY1234567', teamId: 'TEAM123456', topic: 'dev.dozor.app', environment: 'sandbox' });
    expect(config.fcm?.account).toMatchObject({ projectId: 'dozor-test', clientEmail: 'push@dozor-test.iam.gserviceaccount.com', privateKeyId: '0123abcd' });
    const logger = memoryLogger();
    logPushStart(config, logger);
    expect(logger.lines).toEqual([{ level: 'info', event: 'notifier.push', fields: { apns: 'sandbox', fcm: 'on', provisional: 'Q-17, Q-24' } }]);
    const line = JSON.stringify(logger.lines);
    for (const value of ['KEY1234567', 'TEAM123456', 'dozor-test', 'PRIVATE KEY']) expect(line).not.toContain(value);
    // the KeyObject shows no material either
    expect(JSON.stringify(config)).not.toContain('PRIVATE KEY');
    expect(createPushChannel(config, { app: { tenant: () => Promise.reject(new Error('unused')) }, logger })).not.toBeNull();
  });

  it('only one provider: the other is off', () => {
    expect(pushConfigFromEnv(APNS).fcm).toBeNull();
    expect(pushConfigFromEnv(FCM).apns).toBeNull();
    expect(pushConfigFromEnv(APNS).apns?.environment).toBe('production');
  });

  it('some but not all APNs variables fail the start, naming the missing ones', () => {
    expect(errorOf({ APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456' })).toBe('APNS_BUNDLE_ID, APNS_PRIVATE_KEY: required with the other APNS_* variables');
    expect(errorOf({ APNS_ENVIRONMENT: 'sandbox' })).toContain('APNS_ENVIRONMENT');
  });

  it('a malformed value fails naming the variable, never echoing the value', () => {
    const cases: [Record<string, string>, string][] = [
      [{ ...APNS, APNS_KEY_ID: 'short' }, 'APNS_KEY_ID'],
      [{ ...APNS, APNS_TEAM_ID: 'lower12345' }, 'APNS_TEAM_ID'],
      [{ ...APNS, APNS_BUNDLE_ID: 'nodots' }, 'APNS_BUNDLE_ID'],
      [{ ...APNS, APNS_ENVIRONMENT: 'staging' }, 'APNS_ENVIRONMENT'],
      [{ ...APNS, APNS_PRIVATE_KEY: RSA_PEM }, 'APNS_PRIVATE_KEY: not an EC P-256 key'],
      [{ ...APNS, APNS_PRIVATE_KEY: 'sekrit-value' }, 'APNS_PRIVATE_KEY: not a PEM private key'],
      [{ FCM_SERVICE_ACCOUNT: 'sekrit-value' }, 'FCM_SERVICE_ACCOUNT: not JSON'],
      [{ FCM_SERVICE_ACCOUNT: JSON.stringify({ ...ACCOUNT, type: 'user' }) }, 'type must be service_account'],
      [{ FCM_SERVICE_ACCOUNT: JSON.stringify({ ...ACCOUNT, token_uri: 'https://evil.example/token' }) }, 'token_uri must be'],
      [{ FCM_SERVICE_ACCOUNT: JSON.stringify({ ...ACCOUNT, client_email: 'me@gmail.com' }) }, 'client_email'],
      [{ FCM_SERVICE_ACCOUNT: JSON.stringify({ ...ACCOUNT, project_id: 'X' }) }, 'project_id'],
      [{ FCM_SERVICE_ACCOUNT: JSON.stringify({ ...ACCOUNT, private_key: EC_PEM }) }, 'private_key not an RSA key'],
    ];
    for (const [env, expected] of cases) {
      const message = errorOf(env);
      expect(message).toContain(expected);
      for (const value of ['sekrit-value', 'evil.example', 'gmail.com', 'BEGIN']) expect(message).not.toContain(value);
    }
  });
});
