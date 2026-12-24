// Every `dz_<kind>_` credential of Dozor is hidden as a whole (T-477): the base62 tokens of ../tokens, the Telegram and webhook
// secrets, and the base64url ones - the operator credential (`dz_op_` + 32 random bytes, apps/api admin) and the status webhook
// secret (`dz_swsec_` + an HMAC). A base64url body holds `-` and `_` anywhere, also as its first character.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateTelegramSecretToken, generateWebhookSecret } from '../hmac/index.ts';
import { parseKeyring, statusWebhookSecret } from '../keyring/index.ts';
import { issueToken, TOKEN_PREFIXES, type TokenKind } from '../tokens/index.ts';
import { redact, redactText } from './index.ts';

const BODY = 'Qw7Er9Ty2Ui4Op6As8Df1Gh3Jk5Lz0XcVb2Nm4Mq8Wn';
const withAt = (positions: readonly number[], char: string): string =>
  [...BODY].map((c, i) => (positions.includes(i) ? char : c)).join('');

/** Bodies of 43 base64url characters with `-` and `_` at the start, in the middle and at the end. */
const BODIES: readonly (readonly [string, string])[] = [
  ['dash first', withAt([0], '-')],
  ['underscore first', withAt([0], '_')],
  ['dash and underscore first', `-_${BODY.slice(2)}`],
  ['dash second', withAt([1], '-')],
  ['underscore third', withAt([2], '_')],
  ['dash in the middle', withAt([21], '-')],
  ['underscore in the middle', withAt([21], '_')],
  ['several in the middle', withAt([5, 11, 17, 29], '-').replace(/[0-9]/g, '_')],
  ['dash at the end', withAt([42], '-')],
  ['underscore at the end', withAt([42], '_')],
  ['dashes only around', `--${BODY.slice(2, -2)}__`],
];

/** Pieces of the body that would identify it; none may stay in the output. */
function leaks(output: string, credential: string): string[] {
  const body = credential.slice(credential.indexOf('_', 3) + 1);
  const found: string[] = [];
  for (let i = 0; i + 6 <= body.length; i += 1) {
    const piece = body.slice(i, i + 6);
    if (output.includes(piece)) found.push(piece);
  }
  return found;
}

function forms(credential: string): string[] {
  return [
    credential,
    `before ${credential} after`,
    `Authorization: Bearer ${credential}`,
    `authorization=bearer ${credential}`,
    JSON.stringify({ note: credential, n: 1 }),
    JSON.stringify({ payload: JSON.stringify({ note: credential }) }),
    `GET https://dozor.local/api/admin/v1/health?ref=${credential}&page=2 failed`,
    `GET /reset-password#ref=${credential}`,
    `[${credential}],${credential}`,
    `x${credential}`,
  ];
}

describe('base64url bodies with - and _ are hidden as a whole', () => {
  for (const prefix of ['dz_op_', 'dz_swsec_', 'dz_ci_']) {
    it.each(BODIES)(`${prefix} %s`, (_name, body) => {
      expect(body).toHaveLength(43);
      const credential = prefix + body;
      for (const line of forms(credential)) expect(leaks(redactText(line), credential)).toEqual([]);
      expect(redactText(`before ${credential} after`)).toBe('before [redacted] after');
      expect(redactText(JSON.stringify({ note: credential, n: 1 }))).toBe('{"note":"[redacted]","n":1}');
      expect(redactText(`GET https://h.local/x?ref=${credential}&page=2`)).toBe('GET https://h.local/x?ref=[redacted]&page=2');
      expect(JSON.stringify(redact({ note: credential, list: [`at ${credential}`] }))).toBe('{"note":"[redacted]","list":["at [redacted]"]}');
    });
  }
});

describe('every kind of credential of this service', () => {
  const keyring = parseKeyring(`k1:active:${createHash('sha256').update('dozor test fixture').digest('base64')}`);
  const issued: (readonly [string, () => string])[] = [
    ...Object.keys(TOKEN_PREFIXES).map((kind) => [kind, () => issueToken(kind as TokenKind).token.expose()] as const),
    ['telegram', () => generateTelegramSecretToken().expose()],
    ['webhook', () => generateWebhookSecret().expose()],
    ['operator', () => `dz_op_${randomBytes(32).toString('base64url')}`],
    [
      'status webhook',
      () =>
        statusWebhookSecret(keyring, {
          orgId: randomUUID(),
          pageId: randomUUID(),
          subscriberId: randomUUID(),
          confirmIssuedAtMs: 1_700_000_000_000 + Math.floor(Math.random() * 1e9),
        }).expose(),
    ],
  ];

  it.each(issued)('%s', (_name, make) => {
    // 64 random credentials: a base64url one has a `-` or `_` in about half of the draws, in any position.
    for (let i = 0; i < 64; i += 1) {
      const credential = make();
      expect(credential).toMatch(/^dz_[a-z]{2,10}_[A-Za-z0-9_-]{43,49}$/);
      for (const line of forms(credential)) expect(leaks(redactText(line), credential)).toEqual([]);
      expect(redactText(`before ${credential} after`)).toBe('before [redacted] after');
    }
  });
});

describe('near misses stay readable', () => {
  it.each([
    'dz_ci_••••••••7f2a',
    'dz_op_••••••••Ab-_',
    'a separate operator key (dz_op_…)',
    'dz_op_ab-cd is too short to be one',
    'the cookie dz_session is set',
    'env DZ_OP_TOKEN is not read',
    'role dozor_operator, table op_credentials',
    'a well-known snake_case-name in dz_ prose',
  ])('%s', (text) => {
    expect(redactText(text)).toBe(text);
  });
});
