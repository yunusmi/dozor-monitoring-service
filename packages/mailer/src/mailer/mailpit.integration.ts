// Opt-in integration check against the shared Mailpit of the dev stand. Not collected by `pnpm test` (the name is not *.test.ts).
// Run once from packages/mailer:
//   DOZOR_MAILPIT=1 node --experimental-strip-types src/mailer/mailpit.integration.ts
// It sends to SMTP 127.0.0.1:10259, reads the messages back through the UI API on 127.0.0.1:18259, recipients only under
// example.test, and deletes only the messages it sent (by their IDs). The stand is not restarted, reconfigured or cleared.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { createMailer, MailerError, type MailMessage } from './index.ts';

const SMTP_PORT = 10259;
const API = 'http://127.0.0.1:18259/api/v1';
const enabled = process.env.DOZOR_MAILPIT === '1';

const run = randomUUID();
const sentIds: string[] = [];

function record(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || (Array.isArray(value) && value.length === 0);
}

async function api(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(`${API}${path}`, init);
  assert.ok(response.ok, `Mailpit API ${init?.method ?? 'GET'} ${path.split('?')[0]} answered ${response.status}`);
  const text = await response.text();
  if (text === '' || !(response.headers.get('content-type') ?? '').includes('json')) return undefined;
  return JSON.parse(text) as unknown;
}

/** The Mailpit IDs of the messages sent to this address. */
async function idsFor(address: string): Promise<string[]> {
  const found = await api(`/search?query=${encodeURIComponent(`to:${address}`)}&limit=50`);
  const messages = record(found, 'messages');
  assert.ok(Array.isArray(messages));
  return messages.map((m: unknown) => String(record(m, 'ID')));
}

const mailer = createMailer({
  host: '127.0.0.1',
  port: SMTP_PORT,
  tlsMode: 'plain-loopback',
  from: 'dozor@dozor.example.test',
  clientName: 'mailer.dozor.example.test',
  timeouts: { totalTimeoutMs: 15_000, connectTimeoutMs: 5000, greetingTimeoutMs: 5000, idleTimeoutMs: 10_000, closeTimeoutMs: 2000 },
  limits: { maxConcurrentSends: 2, maxServerResponseBytes: 8192, maxBodyBytes: 200_000 },
});

after(async () => {
  await mailer.close();
  if (enabled && sentIds.length > 0) {
    await api('/messages', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ IDs: sentIds }) });
  }
});

void test('sends to Mailpit and reads the message back through its API', { skip: !enabled && 'set DOZOR_MAILPIT=1 to run' }, async () => {
  const to = `t029-${run}@example.test`;
  const subject = `Dozor T-029 ${run} Проверка «API» 🔥`;
  const message: MailMessage = {
    to,
    subject,
    text: `Plain text ${run}\n.\nAfter a lone dot`,
    html: `<p>Html <b>${run}</b></p>`,
    messageId: `<t029-${run}@dozor.example.test>`,
    kind: 'notification',
  };
  const result = await mailer.send(message);
  assert.deepEqual(result, { status: 'sent', messageId: message.messageId, kind: 'notification' });

  const ids = await idsFor(to);
  sentIds.push(...ids);
  assert.equal(ids.length, 1, 'exactly one message arrived');
  const id = ids[0] ?? '';
  const stored = await api(`/message/${id}`);
  assert.equal(record(stored, 'Subject'), subject);
  assert.equal(record(record(stored, 'From'), 'Address'), 'dozor@dozor.example.test');
  const recipients = record(stored, 'To');
  assert.ok(Array.isArray(recipients) && recipients.length === 1);
  assert.equal(record(recipients[0], 'Address'), to);
  assert.ok(isEmpty(record(stored, 'Cc')));
  assert.ok(isEmpty(record(stored, 'Bcc')));
  assert.match(String(record(stored, 'Text')), new RegExp(`Plain text ${run}`));
  assert.match(String(record(stored, 'Text')), /After a lone dot/);
  assert.match(String(record(stored, 'HTML')), new RegExp(`<b>${run}</b>`));
  assert.deepEqual(record(stored, 'Attachments'), []);
  const headers = await api(`/message/${id}/headers`);
  assert.deepEqual(record(headers, 'Message-Id') ?? record(headers, 'Message-ID'), [message.messageId]);
  assert.deepEqual(record(headers, 'Auto-Submitted'), ['auto-generated']);
});

void test('a refused message never reaches Mailpit', { skip: !enabled && 'set DOZOR_MAILPIT=1 to run' }, async () => {
  const to = `t029-refused-${run}@example.test`;
  await assert.rejects(
    mailer.send({
      to,
      subject: `injected ${run}\r\nBcc: t029-bcc-${run}@example.test`,
      text: 'x',
      messageId: `<t029-refused-${run}@dozor.example.test>`,
      kind: 'notification',
    }),
    (error: unknown) => error instanceof MailerError && error.code === 'invalid_message' && error.outcome === 'permanent',
  );
  assert.deepEqual(await idsFor(to), []);
  assert.deepEqual(await idsFor(`t029-bcc-${run}@example.test`), []);
});
