// T-271: the worker signs the unsubscribe links of status page mails; the API must accept exactly those tokens (one layout, two
// copies: apps/worker/src/notifier/status/links.ts). Test-only import of the worker, like agents/handoff.integration.ts.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { unsubscribeToken } from '../../../../worker/src/notifier/status/links.ts';
import { readLink, signLink } from './links.ts';
import { renderSubscriptionMail } from './mail.ts';

const PAGE = '01890000-0000-7000-8000-00000000000a';
const SUB = '01890000-0000-7000-8000-00000000000b';

describe('links of the worker', () => {
  it('a worker unsubscribe token reads in the API with the same claims, and is the token the API would sign', () => {
    const keys = [randomBytes(32), randomBytes(32)];
    const token = unsubscribeToken(keys, PAGE, SUB, 1_765_000_000);
    expect(readLink(keys, token, 'unsubscribe')).toEqual({ purpose: 'unsubscribe', pageId: PAGE, subscriberId: SUB, issuedAt: 1_765_000_000 });
    expect(token).toBe(signLink(keys, { purpose: 'unsubscribe', pageId: PAGE, subscriberId: SUB, issuedAt: 1_765_000_000 }));
    // never a confirmation, never under another key
    expect(readLink(keys, token, 'confirm')).toBeNull();
    expect(readLink([randomBytes(32)], token, 'unsubscribe')).toBeNull();
  });
});

describe('manage mail', () => {
  it('an address subscribed already gets its unsubscribe link and the page, no confirmation link, Russian first', () => {
    const mail = renderSubscriptionMail({ kind: 'manage', to: 'a@example.com', pageName: 'Acme\r\nBcc: x@y', pageUrl: 'https://s/acme', unsubscribeUrl: 'https://s/u' });
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.text).toContain('https://s/u');
    expect(mail.text).toContain('https://s/acme');
    expect(mail.text).not.toContain('confirm');
    expect(mail.text.indexOf('уже подписан')).toBeGreaterThanOrEqual(0);
    expect(mail.text.indexOf('уже подписан')).toBeLessThan(mail.text.indexOf('subscribed already'));
  });
});
