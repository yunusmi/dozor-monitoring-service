// T-271: the worker makes the unsubscribe links of status page mails; the API must accept exactly those tokens (one layout, two
// copies: apps/worker/src/notifier/status/links.ts; format v2 since T-270). Test-only import of the worker, like agents/handoff.integration.ts.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  KEEP_UNSUBSCRIBE_HASH as WORKER_KEEP,
  UNSUBSCRIBE_HASHES as WORKER_HASHES,
  unsubscribeLink as workerLink,
  webhookConfirmLink as workerConfirm,
} from '../../../../worker/src/notifier/status/links.ts';
import { confirmLink, hashListed, KEEP_UNSUBSCRIBE_HASH, readLink, readLinkV2, UNSUBSCRIBE_HASHES, unsubscribeLink, webhookConfirmLink } from './links.ts';
import { renderSubscriptionMail } from './mail.ts';

describe('the confirmation token of a webhook subscriber (T-381)', () => {
  const ref = { orgId: '01890000-0000-7000-8000-000000000009', pageId: '01890000-0000-7000-8000-00000000000a', subscriberId: '01890000-0000-7000-8000-00000000000b' };
  const AT = Date.UTC(2026, 11, 23, 12, 0, 0);

  it('the worker makes the token the API stored the hash of: same ids, key and time, same token; it reads as a confirmation', () => {
    const keys = [randomBytes(32), randomBytes(32)];
    const api = webhookConfirmLink(keys, ref, AT);
    expect(workerConfirm(keys, ref.orgId, ref.pageId, ref.subscriberId, AT)).toEqual(api);
    expect(api.token).toMatch(/^v2\.[A-Za-z0-9_-]{66}\.[A-Za-z0-9_-]{43}$/);
    const read = readLinkV2(api.token, 'confirm');
    expect(read).toEqual({ purpose: 'confirm', ...ref, hash: api.hash });
    expect(readLinkV2(api.token, 'unsubscribe')).toBeNull();
  });

  it('another time, key or subscriber is another token; the unsubscribe and the random confirm links are never it', () => {
    const keys = [randomBytes(32)];
    const api = webhookConfirmLink(keys, ref, AT);
    expect(webhookConfirmLink(keys, ref, AT + 1).hash.equals(api.hash)).toBe(false);
    expect(webhookConfirmLink([randomBytes(32), ...keys], ref, AT).hash.equals(api.hash)).toBe(false);
    expect(webhookConfirmLink([...keys, randomBytes(32)], ref, AT).hash.equals(api.hash)).toBe(true);
    expect(webhookConfirmLink(keys, { ...ref, subscriberId: ref.pageId }, AT).hash.equals(api.hash)).toBe(false);
    expect(unsubscribeLink(keys, ref).hash.equals(api.hash)).toBe(false);
    expect(confirmLink(ref).hash.equals(api.hash)).toBe(false);
  });

  it('refuses a missing key and a time that is not a positive whole number (both copies)', () => {
    for (const at of [0, -1, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      expect(() => webhookConfirmLink([randomBytes(32)], ref, at)).toThrow(TypeError);
      expect(() => workerConfirm([randomBytes(32)], ref.orgId, ref.pageId, ref.subscriberId, at)).toThrow(TypeError);
    }
    expect(() => webhookConfirmLink([], ref, AT)).toThrow(TypeError);
    expect(() => workerConfirm([], ref.orgId, ref.pageId, ref.subscriberId, AT)).toThrow(TypeError);
  });
});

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
