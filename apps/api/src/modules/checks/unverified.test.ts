import { describe, expect, it } from 'vitest';
import { AGENT_CHECKS_EXEMPT, hostsOf, subjectToLimits, type Target } from './unverified.ts';

const target = (kind: string, config: Target['config'], runFrom: string[] = ['fra']): Target => ({ kind, config, runFrom, envIds: null, intervalS: 60 });
const env = (envId: string, baseUrl: string | null) => ({ envId, baseUrl, addressVia: 'cloud' as const, enabled: true });

describe('subjectToLimits', () => {
  it('cloud checks are subject; agent-only checks are exempt (Q-06 parameter); a heartbeat reaches nothing', () => {
    expect(AGENT_CHECKS_EXEMPT).toBe(true);
    expect(subjectToLimits({ kind: 'tcp', runFrom: ['fra'] })).toBe(true);
    expect(subjectToLimits({ kind: 'tcp', runFrom: ['agent:a', 'fra'] })).toBe(true);
    expect(subjectToLimits({ kind: 'tcp', runFrom: ['agent:a'] })).toBe(false);
    expect(subjectToLimits({ kind: 'heartbeat', runFrom: [] })).toBe(false);
  });
});

describe('hostsOf', () => {
  it('http: the host of every environment it runs in, lower case; none without an address', () => {
    const envs = [env('e1', 'https://Shop.Example.com:8443/x'), env('e2', 'https://dev.example.com'), env('e3', null)];
    expect(hostsOf(target('http', {}), envs, ['e1', 'e2', 'e3']).sort()).toEqual(['dev.example.com', 'shop.example.com']);
    expect(hostsOf(target('http', {}), envs, ['e1'])).toEqual(['shop.example.com']);
    expect(hostsOf(target('http', {}), envs, ['e3'])).toEqual([]);
  });

  it('the others: the host of the config; a malformed one is the empty host that no domain covers', () => {
    expect(hostsOf(target('tcp', { host: 'DB.Example.com' }), [], [])).toEqual(['db.example.com']);
    expect(hostsOf(target('dns', { name: 'a.example.com' }), [], [])).toEqual(['a.example.com']);
    expect(hostsOf(target('kafka', { brokers: ['k1.example.com:9092', '[::1]:9092'] }), [], [])).toEqual(['k1.example.com', '::1']);
    expect(hostsOf(target('rabbitmq', { mgmt_url: 'https://mq.example.com:15672' }), [], [])).toEqual(['mq.example.com']);
    expect(hostsOf(target('k8s', { api_url: 'https://k.example.com' }), [], [])).toEqual(['k.example.com']);
    expect(hostsOf(target('node', { url: 'not a url' }), [], [])).toEqual(['']);
    expect(hostsOf(target('tcp', {}), [], [])).toEqual(['']);
    expect(hostsOf(target('heartbeat', {}), [], [])).toEqual([]);
  });
});
