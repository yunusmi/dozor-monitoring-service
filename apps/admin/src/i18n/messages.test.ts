import { describe, expect, it } from 'vitest';
import { FAKE_HEALTH } from '../api/fake';
import { COMPANY_STATES, REGIONS, SIGNUP_FLAGS, HEALTH_STATES } from '../api/types';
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

  it('has a string for every state, flag, region and fake probe name and code', () => {
    const keys: string[] = [
      ...HEALTH_STATES.map((s) => `health.state.${s}`),
      ...COMPANY_STATES.map((s) => `companies.state.${s}`),
      ...SIGNUP_FLAGS.map((s) => `companies.flag.${s}`),
      ...REGIONS.map((s) => `companies.region.${s}`),
    ];
    if (typeof FAKE_HEALTH === 'object' && FAKE_HEALTH !== null && 'components' in FAKE_HEALTH && Array.isArray(FAKE_HEALTH.components)) {
      for (const part of FAKE_HEALTH.components as Array<{ name: string; code?: string }>) {
        keys.push(`health.component.${part.name}`);
        if (part.code !== undefined) keys.push(`health.code.${part.code}`);
      }
    }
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
