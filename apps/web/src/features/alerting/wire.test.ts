// T-167: G2, G3, G4 and N5 through the real client against the contract (features/services/wire.test-utils.ts) and the API as it is
// served (apps/api/src/modules/alerting: rules, documents and channels controllers; /integrations is in the contract but not served).
import { endpoints as alertingEndpoints } from '@dozor/contracts/alerting';
import { endpoints as channelEndpoints } from '@dozor/contracts/channels';
import { ErrorResponse } from '@dozor/contracts/common';
import { endpoints as digestEndpoints } from '@dozor/contracts/digest';
import { endpoints as routeEndpoints } from '@dozor/contracts/routes';
import { endpoints as secretEndpoints } from '@dozor/contracts/secrets';
import { endpoints as templateEndpoints } from '@dozor/contracts/templates';
import { afterEach, describe, expect, it } from 'vitest';
import { contractServer, type ContractServer, type WireCall, type WireReply } from '../services/wire.test-utils';
import { fakeRules } from './fake';
import { readSaveProblem } from './problems';
import { createHttpAlertingSource } from './source';

const ENDPOINTS = [...alertingEndpoints, ...channelEndpoints, ...digestEndpoints, ...routeEndpoints, ...secretEndpoints, ...templateEndpoints];
const TG = '00000000-0000-4000-8000-000000000001';
const HOOK = '00000000-0000-4000-8000-000000000005';
const SECRET = '00000000-0000-4000-8000-000000000d01';
const AT = '2026-11-01T10:00:00.000Z';
const telegram = { id: TG, name: 'Telegram alerts', type: 'telegram', enabled: true, config: { chat_id: '-100200300', topic_id: 4, bot_token: { secret: 'tg-bot' } } };
// as the API shows a webhook to a caller without integrations.manage (T-315): the path is masked, only the host is real
const webhook = { id: HOOK, name: 'Webhook', type: 'webhook', enabled: false, config: { url: 'https://hooks.example.com/…' } };

let server: ContractServer | null = null;
function open(answer: (call: WireCall) => WireReply) {
  server = contractServer(ENDPOINTS, ErrorResponse, answer);
  return { source: createHttpAlertingSource(server.api), calls: server.calls };
}
afterEach(() => {
  expect(server?.problems ?? []).toEqual([]);
  server = null;
});
const signal = () => new AbortController().signal;

describe('the alerting screens speak the contract', () => {
  it('G2 reads and replaces the alert rules as one document', async () => {
    const rules = fakeRules();
    const { source, calls } = open(() => ({ body: rules }));
    const read = await source.getRules(signal());
    await source.putRules({ defaults: read.defaults, overrides: read.overrides });
    expect(calls.map((c) => [c.endpoint, c.idempotencyKey])).toEqual([['alertRules.get', null], ['alertRules.put', null]]);
    expect(calls[1]?.body).toEqual({ defaults: rules.defaults, overrides: [] });
  });

  it('G3 lists, creates, changes, tests and deletes channels; reads the counters and the secret names', async () => {
    const { source, calls } = open((call) => {
      switch (call.endpoint) {
        case 'channels.list': return { body: [telegram, webhook] };
        case 'channels.test': return { status: 200, body: { ok: false, error: 'a test through the shared Dozor bot waits until the chat is confirmed as the company own' } };
        case 'channels.testAll': return { status: 200, body: { results: [{ channel_id: TG, ok: true, error: null }], not_tested: 0 } };
        case 'channels.deliveryStats': return { body: { window_hours: 24, since: AT, truncated: false, totals: { queued: 1, expired: 0, errors: 2 }, channels: [{ channel_id: TG, queued: 1, expired: 0, errors: 2 }] } };
        case 'channels.delete': return { status: 204 };
        case 'secrets.list': return { body: [{ id: SECRET, name: 'tg-bot', type: 'token', used_by: [], value_env_ids: [null], updated_at: AT }] };
        default: return { body: telegram };
      }
    });
    const channels = await source.listChannels(signal());
    expect(channels.map((c) => [c.name, c.detail])).toEqual([['Telegram alerts', '-100200300'], ['Webhook', 'hooks.example.com']]);
    await source.createChannel({ type: 'telegram', name: 'Telegram alerts', enabled: true, config: { chat_id: '-100200300', topic_id: 4, bot_token: { secret: 'tg-bot' } } }, 'channel-key-0001');
    await source.updateChannel(TG, { type: 'telegram', enabled: false });
    expect(await source.testChannel(TG)).toMatchObject({ ok: false });
    expect(await source.testAllChannels()).toEqual({ results: [{ channelId: TG, ok: true, error: null }], notTested: 0 });
    expect((await source.getDeliveryStats(signal())).byChannel.get(TG)).toEqual({ queued: 1, expired: 0, errors: 2 });
    expect(await source.listSecretOptions(signal())).toEqual([{ name: 'tg-bot', type: 'token' }]);
    await source.deleteChannel?.(TG);
    expect(calls.map((c) => [c.endpoint, c.idempotencyKey === null ? null : 'key'])).toEqual([
      ['channels.list', null],
      ['channels.create', 'key'],
      ['channels.update', null],
      ['channels.test', 'key'],
      ['channels.testAll', 'key'],
      ['channels.deliveryStats', null],
      ['secrets.list', null],
      ['channels.delete', null],
    ]);
  });

  it('G3 routing, the digest and the N5 templates', async () => {
    const { source, calls } = open((call) => {
      if (call.endpoint.startsWith('routes.')) return { body: { routes: [{ event: 'critical', channel_id: TG }] } };
      if (call.endpoint.startsWith('digest.')) return { body: { enabled: true, time: '09:00', timezone: 'Europe/Moscow', sections: ['incidents'] } };
      return { body: { event: 'critical', channel: 'telegram', body: '{{service.name}} is down', updated_at: null } };
    });
    expect(await source.putRoutes(await source.getRoutes(signal()))).toEqual([{ event: 'critical', channelId: TG }]);
    await source.putDigest(await source.getDigest(signal()));
    expect((await source.getTemplate('critical', 'telegram', signal())).body).toBe('{{service.name}} is down');
    await source.putTemplate('critical', 'telegram', '{{service.name}} is down');
    expect(calls.map((c) => [c.endpoint, c.params, c.body])).toEqual([
      ['routes.get', {}, undefined],
      ['routes.put', {}, { routes: [{ event: 'critical', channel_id: TG }] }],
      ['digest.get', {}, undefined],
      ['digest.put', {}, { enabled: true, time: '09:00', timezone: 'Europe/Moscow', sections: ['incidents'] }],
      ['templates.get', { event: 'critical', channel: 'telegram' }, undefined],
      ['templates.put', { event: 'critical', channel: 'telegram' }, { body: '{{service.name}} is down' }],
    ]);
  });

  it('the refusals the API sends are read by their code', async () => {
    const replies: WireReply[] = [
      { status: 409, error: { code: 'conflict', message: 'the escalation policy "night" still sends to this channel', field: 'escalation_policies' } },
      { status: 400, error: { code: 'validation_failed', message: 'no such secret', field: 'body.config.bot_token.secret' } },
      { status: 403, error: { code: 'env_scope_denied', message: 'not allowed with access limited to some environments' } },
    ];
    const { source } = open(() => replies.shift() ?? { status: 500, error: { code: 'internal', message: 'x' } });
    await expect(source.deleteChannel?.(TG)).rejects.toMatchObject({ code: 'conflict', message: 'the escalation policy "night" still sends to this channel' });
    await expect(source.createChannel({ type: 'telegram', name: 'x', enabled: true, config: { chat_id: '1', bot_token: { secret: 'nope' } } }, 'channel-key-0002')).rejects.toMatchObject({ field: 'body.config.bot_token.secret' });
    expect(readSaveProblem(await source.putRules(fakeRules()).catch((e: unknown) => e))).toEqual({ kind: 'forbidden' });
  });

  it('G4: the API does not serve /integrations yet (Q-122): a GET is 404 not_found', async () => {
    const { source, calls } = open(() => ({ status: 404, error: { code: 'not_found', message: 'no such endpoint' } }));
    await expect(source.getIntegrations(signal())).rejects.toMatchObject({ code: 'not_found', status: 404 });
    expect(calls.map((c) => c.endpoint)).toEqual(['integrations.get']);
  });
});
