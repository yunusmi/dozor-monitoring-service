// Run from the trusted deployment checkout. Credentials are supplied by the operator's environment.
// No network by default. Never print provider responses, URLs containing tokens or arbitrary errors.
import { pathToFileURL } from 'node:url';

const allowedUpdates = ['message', 'channel_post', 'callback_query'];

export async function registerSharedBot(env, mode = '--check', request = fetch) {
  if (!['--check', '--apply', '--inspect'].includes(mode)) throw new Error('Expected --check, --inspect or --apply');
  const token = env.TELEGRAM_BOT_TOKEN ?? '';
  const secret = env.TELEGRAM_WEBHOOK_SECRET ?? '';
  const username = env.TELEGRAM_BOT_USERNAME ?? '';
  if (!/^[0-9]{5,20}:[A-Za-z0-9_-]{30,80}$/.test(token)) throw new Error('Check TELEGRAM_BOT_TOKEN');
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(secret)) throw new Error('Check TELEGRAM_WEBHOOK_SECRET');
  if (!/^[A-Za-z][A-Za-z0-9_]{1,28}bot$/i.test(username)) throw new Error('Check TELEGRAM_BOT_USERNAME');
  const origin = env.PUBLIC_URL ?? '';
  if (!URL.canParse(origin) || new URL(origin).protocol !== 'https:' || new URL(origin).origin !== origin) {
    throw new Error('PUBLIC_URL must be a canonical HTTPS origin without a trailing slash');
  }
  if (mode === '--check') return 'Shared bot settings valid locally. No network request was made.';
  const url = origin + '/api/v1/telegram/webhook/shared';
  async function call(method, body = {}) {
    try {
      const response = await request('https://api.telegram.org/bot' + token + '/' + method, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const payload = await response.json();
      if (response.ok && payload?.ok === true && payload.result != null) return payload.result;
    } catch {
      // The URL contains the credential. Never propagate a transport error or its cause.
    }
    throw new Error('Telegram ' + method + ' failed');
  }
  const bot = await call('getMe');
  if (bot.is_bot !== true || typeof bot.username !== 'string' || bot.username.toLowerCase() !== username.toLowerCase()) {
    throw new Error('The Telegram bot does not match TELEGRAM_BOT_USERNAME');
  }
  const current = await call('getWebhookInfo');
  if (current.url !== '' && current.url !== url) throw new Error('Refusing to replace another webhook');
  if (mode === '--apply') {
    const ok = await call('setWebhook', { url, secret_token: secret, allowed_updates: allowedUpdates, drop_pending_updates: false });
    if (ok !== true) throw new Error('Telegram did not accept the webhook');
  }
  const result = mode === '--apply' ? await call('getWebhookInfo') : current;
  if (result.url !== url || !Array.isArray(result.allowed_updates) || !allowedUpdates.every((kind) => result.allowed_updates.includes(kind))) {
    throw new Error('Webhook URL or allowed updates do not match the shared bot');
  }
  return 'Telegram bot, webhook URL and update types verified. Test linking separately.';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(await registerSharedBot(process.env, process.argv.length > 3 ? 'invalid' : process.argv[2]));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
