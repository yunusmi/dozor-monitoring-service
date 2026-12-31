// T-340: the switch WORKER_SCHEDULED_SENDS of config.ts (config.test.ts is outside the owns of T-340).
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../config.ts';

describe('WORKER_SCHEDULED_SENDS (config.ts)', () => {
  const base = {
    DATABASE_URL: 'postgresql://dozor_app:secret-app@127.0.0.1:54329/dozor',
    DATABASE_SYSTEM_URL: 'postgresql://dozor_system:secret-system@127.0.0.1:54329/dozor',
    AMQP_URL: 'amqp://user:secret-rabbit@127.0.0.1:56729/vhost',
    REDIS_URL: 'redis://:secret-redis@127.0.0.1:63799',
    WORKER_NOTIFIER: 'on',
    NOTIFIER_EMAIL: 'off',
    NOTIFIER_WEBHOOK: 'off',
    NOTIFIER_TELEGRAM: 'off',
  };

  it('on and off with the notifier; off by default', () => {
    expect(loadConfig({ ...base, WORKER_SCHEDULED_SENDS: 'on' }).scheduledSends).toBe(true);
    expect(loadConfig({ ...base, WORKER_SCHEDULED_SENDS: 'off' }).scheduledSends).toBe(false);
    expect(loadConfig(base).scheduledSends).toBe(false);
    expect(loadConfig({ ...base, WORKER_SCHEDULED_SENDS: '' }).scheduledSends).toBe(false);
  });

  it('lets explicit job switches override either legacy default, and inherits empty values', () => {
    expect(loadConfig(base)).toMatchObject({ scheduledSends: false, shiftReminders: false, sloBurnAlerts: false });
    expect(loadConfig({ ...base, WORKER_SCHEDULED_SENDS: 'on', WORKER_SHIFT_REMINDERS: '', WORKER_SLO_BURN_ALERTS: '' }))
      .toMatchObject({ scheduledSends: true, shiftReminders: true, sloBurnAlerts: true });
    expect(loadConfig({ ...base, WORKER_SCHEDULED_SENDS: 'off', WORKER_SHIFT_REMINDERS: 'on', WORKER_SLO_BURN_ALERTS: 'on' }))
      .toMatchObject({ scheduledSends: false, shiftReminders: true, sloBurnAlerts: true });
    expect(loadConfig({ ...base, WORKER_SCHEDULED_SENDS: 'on', WORKER_SHIFT_REMINDERS: 'off', WORKER_SLO_BURN_ALERTS: 'off' }))
      .toMatchObject({ scheduledSends: true, shiftReminders: false, sloBurnAlerts: false });
  });

  it.each(['WORKER_SHIFT_REMINDERS', 'WORKER_SLO_BURN_ALERTS'])('checks %s even with the legacy switch off', (name) => {
    expect(() => loadConfig({ ...base, [name]: 'YES' })).toThrow(name + ': must be on or off');
    expect(() => loadConfig({ ...base, WORKER_NOTIFIER: 'off', [name]: 'on' })).toThrow(name + ': on needs WORKER_NOTIFIER=on');
  });

  it('refuses another value, and on without the notifier (the jobs run where the relay runs)', () => {
    for (const value of ['yes', 'ON', ' on', '1']) expect(() => loadConfig({ ...base, WORKER_SCHEDULED_SENDS: value })).toThrow('WORKER_SCHEDULED_SENDS: must be on or off');
    expect(() => loadConfig({ ...base, WORKER_NOTIFIER: 'off', WORKER_SCHEDULED_SENDS: 'on' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, WORKER_NOTIFIER: 'off', WORKER_SCHEDULED_SENDS: 'on' })).toThrow('WORKER_SCHEDULED_SENDS: on needs WORKER_NOTIFIER=on');
    expect(loadConfig({ ...base, WORKER_NOTIFIER: 'off', WORKER_SCHEDULED_SENDS: 'off' }).scheduledSends).toBe(false);
  });
});
