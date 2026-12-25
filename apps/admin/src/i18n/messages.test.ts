import { describe, expect, it } from 'vitest';
import { FAKE_HEALTH } from '../api/fake';
import { normalizeHealth } from '../api/normalize';
import { COMPANY_STATES, REGION_FILTERS, REGIONS, SIGNUP_FLAGS, HEALTH_STATES, type AdminApiErrorCode } from '../api/types';

/** Every code of AdminApiError (a Record forces the list to stay complete). */
const ERROR_CODE_SET: Readonly<Record<AdminApiErrorCode, true>> = {
  unauthenticated: true,
  not_found: true,
  unavailable: true,
  invalid_response: true,
  invalid_request: true,
  invalid_state: true,
  conflict: true,
  rate_limited: true,
};
const ERROR_CODES = Object.keys(ERROR_CODE_SET);
import { isMessageKey, MESSAGES, translate, type MessageKey } from './messages';

const placeholders = (text: string): string[] => [...text.matchAll(/\{([A-Za-z_]+)\}/g)].map((m) => m[1] ?? '').sort();

describe('messages', () => {
  it('en has exactly the keys of ru, with the same placeholders, and nothing is empty', () => {
    const ru = MESSAGES.ru;
    const en = MESSAGES.en;
    expect(Object.keys(en).sort()).toEqual(Object.keys(ru).sort());
    for (const key of Object.keys(ru) as MessageKey[]) {
      expect(ru[key].trim(), key).not.toBe('');
      expect(en[key].trim(), key).not.toBe('');
      expect(placeholders(en[key]), key).toEqual(placeholders(ru[key]));
    }
  });

  it('has a string for every state, flag, region, channel, error code and part name and code the server sends today', () => {
    const keys: string[] = [
      ...HEALTH_STATES.map((s) => `health.state.${s}`),
      ...COMPANY_STATES.map((s) => `companies.state.${s}`),
      ...SIGNUP_FLAGS.map((s) => `companies.flag.${s}`),
      ...SIGNUP_FLAGS.map((s) => `flag.short.${s}`),
      ...REGIONS.map((s) => `companies.region.${s}`),
      ...REGION_FILTERS.map((s) => `companies.region.${s}`),
      // DeliveryCount.channel of the contract; outbox statuses of the database.
      ...['email', 'push', 'telegram', 'webhook', 'other'].map((c) => `channel.${c}`),
      ...['pending', 'sent', 'failed', 'expired'].map((s) => `delivery.status.${s}`),
      ...ERROR_CODES.map((c) => `common.error.${c}`),
      // apps/api admin/health.ts: databaseHealth parts and codes, UNMONITORED_PARTS.
      ...['api', 'postgres', 'agents', 'scheduler', 'workers', 'notifier', 'redis', 'rabbitmq', 'backups', 'disk'].map((p) => `health.component.${p}`),
      ...['agents_offline', 'checks_due_late', 'outbox_late', 'report_invalid', 'timeout', 'probe_failed', 'unspecified'].map((c) => `health.code.${c}`),
      'regions.unavailable',
      ...['announcements', 'audit'].map((s) => `notAvailable.${s}`),
    ];
    const snapshot = normalizeHealth(FAKE_HEALTH);
    for (const part of snapshot.components) {
      if (!part.name.startsWith('queue_')) keys.push(`health.component.${part.name}`);
      if (part.code !== null) keys.push(`health.code.${part.code}`);
    }
    for (const name of snapshot.unmonitored) keys.push(`health.component.${name}`);
    for (const key of keys) expect(isMessageKey(key), key).toBe(true);
  });

  it('substitutes params and keeps an unknown placeholder visible', () => {
    expect(translate('ru', 'health.updated', { time: '12:00' })).toBe('Обновлено 12:00');
    expect(translate('en', 'health.updated')).toBe('Updated {time}');
  });

  it('isMessageKey does not accept inherited names', () => {
    expect(isMessageKey('toString')).toBe(false);
    expect(isMessageKey('health.component.nope')).toBe(false);
  });
});
