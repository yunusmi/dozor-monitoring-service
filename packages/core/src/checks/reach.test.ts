// What a check reaches and whether the limits of unconfirmed domains apply to it (T-353: moved here from the API, shared with the worker).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_CHECKS_EXEMPT, hostsOf, runEnvIdsOf, runsFromCloud, subjectToLimits, UNCONFIRMED_DOMAIN_LIMITS } from './index.ts';
import type { SubjectRules } from './index.ts';

const CLOUD = ['fra', 'hel', 'msk'];
const EXEMPT: SubjectRules = { cloudLocations: CLOUD, agentChecksExempt: true };
const NOT_EXEMPT: SubjectRules = { cloudLocations: CLOUD, agentChecksExempt: false };
const target = (kind: string, config: Record<string, unknown>) => ({ kind, config });
const env = (envId: string, baseUrl: string | null, enabled = true) => ({ envId, baseUrl, enabled });

test('the Q-06 placeholders: 300 s, 20 checks, agent checks exempt', () => {
  assert.deepEqual({ ...UNCONFIRMED_DOMAIN_LIMITS }, { minIntervalSeconds: 300, maxChecksPerCompany: 20 });
  assert.ok(Object.isFrozen(UNCONFIRMED_DOMAIN_LIMITS));
  assert.equal(AGENT_CHECKS_EXEMPT, true);
});

test('runsFromCloud: any cloud location; an agent or an unknown name is none', () => {
  assert.equal(runsFromCloud(['fra'], CLOUD), true);
  assert.equal(runsFromCloud(['agent:a', 'hel'], CLOUD), true);
  assert.equal(runsFromCloud(['agent:a'], CLOUD), false);
  assert.equal(runsFromCloud(['FRA', 'ams'], CLOUD), false);
  assert.equal(runsFromCloud([], CLOUD), false);
});

test('subjectToLimits: cloud checks are; agent-only checks by the parameter; a heartbeat never', () => {
  assert.equal(subjectToLimits({ kind: 'tcp', runFrom: ['fra'] }, EXEMPT), true);
  assert.equal(subjectToLimits({ kind: 'tcp', runFrom: ['agent:a', 'fra'] }, EXEMPT), true);
  assert.equal(subjectToLimits({ kind: 'tcp', runFrom: ['agent:a'] }, EXEMPT), false);
  assert.equal(subjectToLimits({ kind: 'tcp', runFrom: ['agent:a'] }, NOT_EXEMPT), true);
  assert.equal(subjectToLimits({ kind: 'heartbeat', runFrom: ['fra'] }, NOT_EXEMPT), false);
});

test('runEnvIdsOf: own list or the service, enabled and live only', () => {
  const service = { envs: [env('e1', null), env('e2', null, false), env('e3', null)] };
  assert.deepEqual(runEnvIdsOf({ envIds: null }, service, ['e1', 'e2', 'e3']), ['e1', 'e3']);
  assert.deepEqual(runEnvIdsOf({ envIds: null }, service, ['e1']), ['e1']);
  assert.deepEqual(runEnvIdsOf({ envIds: ['e2', 'e3'] }, service, ['e1', 'e2', 'e3']), ['e3']);
  assert.deepEqual(runEnvIdsOf({ envIds: [] }, service, ['e1', 'e2', 'e3']), []);
});

test('hostsOf http: the host of every environment it runs in, lower case; none without an address', () => {
  const envs = [env('e1', 'https://Shop.Example.com:8443/x'), env('e2', 'https://dev.example.com'), env('e3', null)];
  assert.deepEqual(hostsOf(target('http', {}), envs, ['e1', 'e2', 'e3']).sort(), ['dev.example.com', 'shop.example.com']);
  assert.deepEqual(hostsOf(target('http', {}), envs, ['e1']), ['shop.example.com']);
  assert.deepEqual(hostsOf(target('http', {}), envs, ['e3']), []);
  assert.deepEqual(hostsOf(target('http', {}), [env('e1', 'not a url')], ['e1']), ['']);
});

test('hostsOf of the other kinds: the address of the config; a malformed one is the empty host no domain covers', () => {
  assert.deepEqual(hostsOf(target('tcp', { host: 'DB.Example.com' }), [], []), ['db.example.com']);
  assert.deepEqual(hostsOf(target('ssl', { host: 'a.example.com' }), [], []), ['a.example.com']);
  assert.deepEqual(hostsOf(target('postgres', { host: 7 }), [], []), ['']);
  assert.deepEqual(hostsOf(target('dns', { name: 'a.example.com' }), [], []), ['a.example.com']);
  assert.deepEqual(hostsOf(target('kafka', { brokers: ['k1.example.com:9092', '[::1]:9092', 'bare'] }), [], []), ['k1.example.com', '::1', 'bare']);
  assert.deepEqual(hostsOf(target('kafka', { brokers: 'k1.example.com:9092' }), [], []), ['']);
  assert.deepEqual(hostsOf(target('rabbitmq', { mgmt_url: 'https://mq.example.com:15672' }), [], []), ['mq.example.com']);
  assert.deepEqual(hostsOf(target('k8s', { api_url: 'https://k.example.com' }), [], []), ['k.example.com']);
  assert.deepEqual(hostsOf(target('node', { url: 'not a url' }), [], []), ['']);
  assert.deepEqual(hostsOf(target('tcp', {}), [], []), ['']);
  assert.deepEqual(hostsOf(target('heartbeat', {}), [], []), []);
  assert.deepEqual(hostsOf(target('unknown', { host: 'x.example.com' }), [], []), []);
});
