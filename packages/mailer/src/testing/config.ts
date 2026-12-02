import type { MailerConfig, MailMessage } from '../mailer/index.ts';

/** A complete config for a fake server on loopback; every field is explicit, tests override what they exercise. */
export function testConfig(port: number, overrides: Partial<MailerConfig> = {}): MailerConfig {
  return {
    host: '127.0.0.1',
    port,
    tlsMode: 'plain-loopback',
    from: 'dozor@dozor.example.test',
    clientName: 'mailer.dozor.example.test',
    timeouts: { totalTimeoutMs: 3000, connectTimeoutMs: 1000, greetingTimeoutMs: 1000, idleTimeoutMs: 1000, closeTimeoutMs: 500 },
    limits: { maxConcurrentSends: 4, maxServerResponseBytes: 4096, maxBodyBytes: 200_000 },
    ...overrides,
  };
}

/** A valid message; the overrides may be wrong on purpose, the mailer must refuse them at run time. */
export function testMessage(overrides: Readonly<Record<string, unknown>> = {}): MailMessage {
  const message: unknown = {
    to: 'user@example.test',
    subject: 'Check failed',
    text: 'The check failed.',
    html: '<p>The check failed.</p>',
    messageId: '<n-1@dozor.example.test>',
    kind: 'notification',
    ...overrides,
  };
  // The one deliberate cast of the tests: the type is bypassed to prove the run-time checks.
  return message as MailMessage;
}
