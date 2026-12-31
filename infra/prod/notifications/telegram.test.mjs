import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { registerSharedBot } from './telegram.mjs';

const env = {
  PUBLIC_URL: 'https://dashboard.example',
  TELEGRAM_BOT_TOKEN: '12345:' + 'x'.repeat(36),
  TELEGRAM_BOT_USERNAME: 'example_bot',
  TELEGRAM_WEBHOOK_SECRET: 's'.repeat(42),
};
const registered = { url: env.PUBLIC_URL + '/api/v1/telegram/webhook/shared', allowed_updates: ['message', 'channel_post', 'callback_query'] };
const bot = { is_bot: true, username: 'Example_Bot' };

function stub(...results) {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ method: url.split('/').pop(), options });
    return { ok: true, json: async () => ({ ok: true, result: results.shift() }) };
  };
  return { request, calls };
}

test('no invocation or malformed CLI options make requests by default', async () => {
  const { request, calls } = stub();
  assert.match(await registerSharedBot(env, undefined, request), /locally/);
  await assert.rejects(registerSharedBot(env, '--wrong', request), /Expected/);
  for (const field of Object.keys(env)) await assert.rejects(registerSharedBot({ ...env, [field]: '' }, '--apply', request), new RegExp(field));
  for (const PUBLIC_URL of ['https://name@demo.example', 'http://demo.example', 'https://demo.example/webhook']) {
    await assert.rejects(registerSharedBot({ ...env, PUBLIC_URL }, '--apply', request), /PUBLIC_URL/);
  }
  assert.equal(calls.length, 0);
});

test('apply confirms bot and endpoint, keeps pending updates and verifies readback', async () => {
  const { request, calls } = stub(bot, { url: '' }, true, registered);
  await registerSharedBot(env, '--apply', request);
  assert.deepEqual(calls.map(c => c.method), ['getMe', 'getWebhookInfo', 'setWebhook', 'getWebhookInfo']);
  assert.ok(calls.every(c => c.options.redirect === 'error' && c.options.method === 'POST'));
  assert.deepEqual(JSON.parse(calls[2].options.body), { ...registered, secret_token: env.TELEGRAM_WEBHOOK_SECRET, drop_pending_updates: false });
  await assert.rejects(registerSharedBot(env, '--apply', stub(bot, registered, true, { ...registered, allowed_updates: ['message'] }).request), /allowed updates/);
});

test('inspection does not change anything, mismatched bot and webhooks are refused', async () => {
  const valid = stub(bot, registered);
  await registerSharedBot(env, '--inspect', valid.request);
  assert.deepEqual(valid.calls.map(c => c.method), ['getMe', 'getWebhookInfo']);
  for (const fake of [stub({ is_bot: true, username: 'other' }), stub(bot, { url: 'https://other.example' }), stub(bot, {})]) {
    await assert.rejects(registerSharedBot(env, '--apply', fake.request), /bot does not match|Refusing/);
    assert.ok(!fake.calls.some(c => c.method === 'setWebhook'));
  }
});

test('transport errors never expose tokens or payloads', async () => {
  await assert.rejects(registerSharedBot(env, '--apply', async url => { throw new Error(url); }), { message: 'Telegram getMe failed' });
});

test('the API and worker receive the settings they use without sharing bot credentials', () => {
  const compose = readFileSync(new URL('../compose.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const service = name => compose.split('\n  ' + name + ':\n')[1].split(/\n  \w+:/)[0];
  const api = service('api');
  const worker = service('worker');
  for (const name of ['TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_BOT_USERNAME']) {
    assert.ok(api.includes('- ' + name));
    assert.ok(!worker.includes('- ' + name));
  }
  for (const name of ['TELEGRAM_BOT_TOKEN', 'WORKER_SLO_BURN_ALERTS', 'WORKER_SHIFT_REMINDERS', 'APNS_PRIVATE_KEY', 'FCM_SERVICE_ACCOUNT']) {
    assert.ok(worker.includes('- ' + name));
    assert.ok(!api.includes('- ' + name));
  }
});
