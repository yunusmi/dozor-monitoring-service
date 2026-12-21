// T-271: the worker makes the unsubscribe links of status page mails; the API must accept exactly those tokens (one layout, two
// copies: apps/worker/src/notifier/status/links.ts; format v2 since T-270). Test-only import of the worker, like agents/handoff.integration.ts.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { KEEP_UNSUBSCRIBE_HASH as WORKER_KEEP, UNSUBSCRIBE_HASHES as WORKER_HASHES, unsubscribeLink as workerLink } from '../../../../worker/src/notifier/status/links.ts';
import { hashListed, KEEP_UNSUBSCRIBE_HASH, readLink, readLinkV2, UNSUBSCRIBE_HASHES, unsubscribeLink } from './links.ts';
import { renderSubscriptionMail } from './mail.ts';

const ORG = '01890000-0000-7000-8000-000000000009';
const PAGE = '01890000-0000-7000-8000-00000000000a';
const SUB = '01890000-0000-7000-8000-00000000000b';

describe('links of the worker', () => {
  it('a worker unsubscribe token is the token the API makes, reads with the same ids, and its hash is the one the API checks', () => {
    const keys = [randomBytes(32), randomBytes(32)];
    const fromWorker = workerLink(keys, ORG, PAGE, SUB);
    const fromApi = unsubscribeLink(keys, { orgId: ORG, pageId: PAGE, subscriberId: SUB });
    expect(fromWorker).toEqual(fromApi);
    // the same bound and the same statements that keep the hash
    expect(WORKER_HASHES).toBe(UNSUBSCRIBE_HASHES);
    expect(WORKER_KEEP).toEqual(KEEP_UNSUBSCRIBE_HASH);
    const read = readLinkV2(fromWorker.token, 'unsubscribe');
    expect(read).toEqual({ purpose: 'unsubscribe', orgId: ORG, pageId: PAGE, subscriberId: SUB, hash: fromWorker.hash });
    expect(read !== null && hashListed(read.hash, [fromWorker.hash])).toBe(true);
    // never a confirmation, and never a v1 token under any key
    expect(readLinkV2(fromWorker.token, 'confirm')).toBeNull();
    expect(readLink(keys, fromWorker.token, 'unsubscribe')).toBeNull();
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
