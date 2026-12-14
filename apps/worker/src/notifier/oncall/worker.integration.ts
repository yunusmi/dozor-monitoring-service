// T-340 against the dev stand (slot DOZOR_IT_SLOT): a worker built by startWorker with WORKER_SCHEDULED_SENDS=on writes the digest of a
// company whose send time has come and delivers it once to the address of the channel routed to `digest`, through the mailer the worker
// made (a fake transport: nothing leaves the process); further passes of the job write and send nothing more; close() stops the jobs.
import { randomBytes } from 'node:crypto';
import { uuidv7 } from '@dozor/database/client';
import type { MailMessage } from '@dozor/mailer/mailer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../config.ts';
import { AMQP_URL, type App, appDatabase, createCompany, DATABASE, REDIS_URL, type System, systemDatabase, waitFor } from '../../integration/support.ts';
import { startWorker, type WorkerMailer } from '../../worker.ts';
import { memoryLogger } from '../core/fakes.test-support.ts';

let app: App;
let system: System;
beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});
afterAll(async () => {
  await app.close();
  await system.close();
});

const env = {
  DATABASE_URL: `postgresql://dozor_app:dev-only-app@127.0.0.1:54329/${DATABASE}`,
  DATABASE_SYSTEM_URL: `postgresql://dozor_system:dev-only-system@127.0.0.1:54329/${DATABASE}`,
  AMQP_URL,
  REDIS_URL,
  WORKER_SCHEDULER: 'off',
  WORKER_NOTIFIER: 'on',
  WORKER_SCHEDULED_SENDS: 'on',
  NOTIFIER_EMAIL: 'on',
  NOTIFIER_WEBHOOK: 'off',
  NOTIFIER_TELEGRAM: 'off',
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: '10259',
  SMTP_TLS: 'plain-loopback',
  SMTP_FROM: 'alerts@notify.dozor.example',
  NOTIFIER_MESSAGE_ID_DOMAIN: 'notify.dozor.example',
  // NOTIFIER_EMAIL=on needs the keyring of the invite mail (T-251)
  ENCRYPTION_KEY: `k1:active:${randomBytes(32).toString('base64')}`,
};

function fakeMailer(): WorkerMailer & { readonly sent: MailMessage[] } {
  const sent: MailMessage[] = [];
  return {
    sent,
    send: (message) => {
      sent.push(message);
      return Promise.resolve({ status: 'sent', messageId: message.messageId ?? '', kind: 'notification' });
    },
    close: () => Promise.resolve(),
  };
}

describe('the scheduled sends of a built worker (T-340)', () => {
  it('a digest whose send time has come is written once and delivered once', async () => {
    // rows of earlier runs in this slot are final: only the rows of this test are delivered
    await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE status = 'pending'"));
    const c = await createCompany(app, 0);
    const address = `ops-${c.orgId}@example.test`;
    const channelId = uuidv7();
    await app.tenant(c.orgId, async ({ query }) => {
      const [now] = await query('SELECT now() AS now');
      const at = now?.['now'];
      if (!(at instanceof Date)) throw new Error('the database gave no time');
      // two minutes ago in UTC: the slot of today has come, well inside the 60 minutes a late digest is still sent (maxLateMs)
      const slot = new Date(at.getTime() - 2 * 60_000);
      const sendTime = `${String(slot.getUTCHours()).padStart(2, '0')}:${String(slot.getUTCMinutes()).padStart(2, '0')}`;
      await query("INSERT INTO digest_settings (org_id, enabled, send_time, timezone, sections, enabled_at) VALUES ($1, true, $2, 'UTC', $3::text[], $4)", [
        c.orgId,
        sendTime,
        ['services', 'alerts'],
        new Date(at.getTime() - 10 * 86_400_000),
      ]);
      await query("INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'email', 'Ops', $3::jsonb)", [c.orgId, channelId, JSON.stringify({ addresses: [address] })]);
      await query("INSERT INTO routes (org_id, event, channel_id) VALUES ($1, 'digest', $2)", [c.orgId, channelId]);
    });
    const mailer = fakeMailer();
    const logger = memoryLogger();
    const mine = () => mailer.sent.filter((m) => m.to === address);
    const worker = await startWorker(loadConfig(env), { logger, runner: null, relayTickMs: 50, scheduledTickMs: 200, mailer: () => mailer });
    try {
      expect(worker.scheduledSends).not.toBeNull();
      await waitFor(() => Promise.resolve(mine().length > 0), 30_000, 'the digest mail').catch((error: unknown) => {
        throw new Error(`${error instanceof Error ? error.message : 'timeout'}: ${JSON.stringify(logger.events().filter((e) => !e.startsWith('notifier.published')).slice(-20))}`);
      });
      // many more passes of the job (every 200 ms) and of the relay: nothing more is written or sent
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(mine()).toHaveLength(1);
      expect(mine()[0]?.subject).toMatch(/^Дайджест Dozor за \d{2}\.\d{2}\.\d{4}$/);
      expect(mine()[0]?.messageId).toMatch(/^<dozor-\d+@notify\.dozor\.example>$/);
      const state = await app.tenant(c.orgId, async ({ query }) => ({
        once: await query("SELECT key FROM scheduled_sends WHERE org_id = $1 AND kind = 'digest'", [c.orgId]),
        rows: await query("SELECT status, payload->>'source' AS source FROM outbox WHERE org_id = $1 AND kind = 'notify' ORDER BY id", [c.orgId]),
      }));
      expect(state.once).toHaveLength(1);
      expect(state.rows).toEqual([
        { status: 'sent', source: 'digest' },
        { status: 'sent', source: 'notice' },
      ]);
      expect(logger.events()).toContain('notifier.notices');
      expect(logger.events()).not.toContain('notifier.scheduled_sends_off');
    } finally {
      await worker.close(2_000);
      // the company sends no digest on a later run of this slot
      await app.tenant(c.orgId, async ({ query }) => query('UPDATE digest_settings SET enabled = false, enabled_at = NULL WHERE org_id = $1', [c.orgId]));
    }
    // the jobs stopped with the worker: no pass writes after close()
    expect(logger.events()).toContain('worker.stopped');
  });
});
