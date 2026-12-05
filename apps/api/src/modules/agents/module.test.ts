// Where agent results go, by the environment (T-215): the broker with AMQP_URL; without it the store writes them without the incident
// engine, which production refuses.
import { describe, expect, it } from 'vitest';
import { handoffSettings } from './module.ts';

describe('agent results settings', () => {
  it('production without AMQP_URL refuses to start: results would never reach the incident engine', () => {
    expect(() => handoffSettings(undefined, { NODE_ENV: 'production' })).toThrow(/AMQP_URL is required in production/);
    expect(() => handoffSettings(undefined, { NODE_ENV: 'production', AMQP_URL: '' })).toThrow(/AMQP_URL is required in production/);
  });

  it('production with AMQP_URL hands results to the broker', () => {
    expect(handoffSettings(undefined, { NODE_ENV: 'production', AMQP_URL: 'amqps://user:pass@rabbit.example.com/v' })).toEqual({
      url: 'amqps://user:pass@rabbit.example.com/v',
    });
  });

  it('outside production without AMQP_URL the store writes results (a single process for development)', () => {
    expect(handoffSettings(undefined, {})).toBeNull();
    expect(handoffSettings(undefined, { NODE_ENV: 'development' })).toBeNull();
  });

  it('an AMQP_URL that is not amqp:// or amqps:// fails the start, without the value in the message', () => {
    expect(() => handoffSettings(undefined, { AMQP_URL: 'http://user:secret-value@broker/' })).toThrow(/AMQP_URL must be/);
    expect(() => handoffSettings(undefined, { AMQP_URL: 'http://user:secret-value@broker/' })).not.toThrow(/secret-value/);
  });

  it('settings given in code win over the environment (tests)', () => {
    expect(handoffSettings(null, { NODE_ENV: 'production' })).toBeNull();
    expect(handoffSettings({ url: 'amqp://broker/v' }, {})).toEqual({ url: 'amqp://broker/v' });
  });
});
