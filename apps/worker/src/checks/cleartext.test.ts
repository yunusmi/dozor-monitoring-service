import { describe, expect, it } from 'vitest';
import { cleartextCredentials } from './cleartext.ts';
import { CLEARTEXT_CREDENTIALS, KAFKA_RULES } from './rules.ts';

const secret = (name: string) => ({ secret: name });

describe('cleartext credentials from the cloud (Q-86, interim: refuse)', () => {
  it('the interim rule refuses, and Kafka follows the same rule', () => {
    expect(CLEARTEXT_CREDENTIALS).toBe('refuse');
    expect(KAFKA_RULES.allowPlainWithoutTls).toBe(false);
  });

  it('postgres: a password without ssl', () => {
    const base = { host: 'db.example.com', port: 5432, db: 'app', user: 'u', password: secret('pg'), reject_unauthorized: true };
    expect(cleartextCredentials('postgres', { ...base, ssl: false }, null)).toBe('password');
    expect(cleartextCredentials('postgres', { ...base, ssl: true }, null)).toBeNull();
  });

  it('redis: a password without tls; no password is fine', () => {
    const base = { host: 'cache.example.com', port: 6379, reject_unauthorized: true };
    expect(cleartextCredentials('redis', { ...base, tls: false, password: secret('r') }, null)).toBe('password');
    expect(cleartextCredentials('redis', { ...base, tls: true, password: secret('r') }, null)).toBeNull();
    expect(cleartextCredentials('redis', { ...base, tls: false }, null)).toBeNull();
  });

  it('rabbitmq: basic auth to a management API over http://', () => {
    const base = { auth: secret('mq'), vhost: '/', queues: '*', max_ready: 1000, no_consumers_s: 120, reject_unauthorized: true };
    expect(cleartextCredentials('rabbitmq', { ...base, mgmt_url: 'http://mq.example.com:15672' }, null)).toBe('auth');
    expect(cleartextCredentials('rabbitmq', { ...base, mgmt_url: 'HTTP://mq.example.com' }, null)).toBe('auth');
    expect(cleartextCredentials('rabbitmq', { ...base, mgmt_url: 'https://mq.example.com' }, null)).toBeNull();
  });

  it('kafka: SASL without TLS', () => {
    const base = { brokers: ['k.example.com:9092'], min_brokers: 1, groups: '*', max_lag: 5000 };
    expect(cleartextCredentials('kafka', { ...base, tls: false, sasl: 'plain', auth: secret('k') }, null)).toBe('auth');
    expect(cleartextCredentials('kafka', { ...base, tls: false, sasl: 'scram-sha-256', auth: secret('k') }, null)).toBe('auth');
    expect(cleartextCredentials('kafka', { ...base, tls: true, sasl: 'plain', auth: secret('k') }, null)).toBeNull();
    expect(cleartextCredentials('kafka', { ...base, tls: false }, null)).toBeNull();
  });

  it('http: a secret header to an http:// address', () => {
    const config = { method: 'GET', path: '/', headers: [{ k: 'Authorization', secret: 'api' }], expect: { status: 200 } };
    expect(cleartextCredentials('http', config, 'http://api.example.com')).toBe('headers');
    expect(cleartextCredentials('http', config, 'https://api.example.com')).toBeNull();
    expect(cleartextCredentials('http', { ...config, headers: [{ k: 'X-Env', v: 'prod' }] }, 'http://api.example.com')).toBeNull();
  });

  it('fails closed: a missing or non-boolean TLS flag, or an address that is not https://, counts as cleartext', () => {
    const pg = { host: 'db.example.com', port: 5432, db: 'app', user: 'u', password: secret('pg'), reject_unauthorized: true };
    expect(cleartextCredentials('postgres', pg, null)).toBe('password');
    expect(cleartextCredentials('postgres', { ...pg, ssl: 'true' }, null)).toBe('password');
    expect(cleartextCredentials('postgres', { ...pg, ssl: 1 }, null)).toBe('password');
    expect(cleartextCredentials('redis', { host: 'cache.example.com', port: 6379, password: secret('r') }, null)).toBe('password');
    expect(cleartextCredentials('redis', { host: 'cache.example.com', port: 6379, password: secret('r'), tls: null }, null)).toBe('password');
    const mq = { auth: secret('mq'), vhost: '/' };
    expect(cleartextCredentials('rabbitmq', { ...mq }, null)).toBe('auth');
    expect(cleartextCredentials('rabbitmq', { ...mq, mgmt_url: 'ftp://mq.example.com' }, null)).toBe('auth');
    expect(cleartextCredentials('rabbitmq', { ...mq, mgmt_url: 'mq.example.com:15672' }, null)).toBe('auth');
    expect(cleartextCredentials('kafka', { brokers: ['k.example.com:9092'], sasl: 'plain', auth: secret('k') }, null)).toBe('auth');
    const http = { method: 'GET', path: '/', headers: [{ k: 'Authorization', secret: 'api' }] };
    expect(cleartextCredentials('http', http, null)).toBe('headers');
    expect(cleartextCredentials('http', http, 'ws://api.example.com')).toBe('headers');
    expect(cleartextCredentials('http', http, 'HTTPS://api.example.com')).toBeNull();
    expect(cleartextCredentials('postgres', 'not an object', null)).toBe('password');
  });

  it('kinds without a credential on the wire', () => {
    expect(cleartextCredentials('tcp', { host: 'example.com', port: 23 }, null)).toBeNull();
    expect(cleartextCredentials('node', { url: 'http://n.example.com:9100/metrics' }, null)).toBeNull();
  });
});
