// Structural tests over every contract domain: one source of endpoints for API, web and OpenAPI.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { type Endpoint, SECRET_NAME_PATTERN, SecretRef, pathParamNames } from './common/index.ts';
import { boundsOf, isStrictObject, nodeOf, rec, walk } from './common/schema-walk.ts';
import { ENDPOINT_TABLE } from './endpoint-table.ts';
import { leakedNames } from './leaks.ts';
import { Invite, InvitePreview, InviteRequest, MAX_TEAMS, Member, TeamsInput, UpdateMemberRequest, invitesPreview, orgsInvitesCreate } from './orgs/index.ts';
import { tableRow } from './table-row.ts';

const SRC = dirname(fileURLToPath(import.meta.url));

const DOMAINS = [
  'common', 'auth', 'me', 'orgs', 'environments', 'services', 'checks', 'secrets', 'agents', 'heartbeat', 'incidents',
  'analytics', 'maintenance', 'oncall', 'policies', 'alerting', 'channels', 'routes', 'templates', 'digest', 'slo',
  'deploys', 'status-pages', 'public', 'imports', 'ws', 'agent-protocol', 'push', 'telegram', 'search',
  // The operator API (T-198): its list is `adminEndpoints`, not `endpoints`, so the routes of companies checked here never include it.
  'admin',
] as const;

/**
 * The Telegram webhook (T-301): public, because Telegram has no session or token of ours (its secret header is checked by the API
 * before the pipeline), and its body is Telegram's Update, whose new fields are dropped, never refused (a refused update comes again).
 */
const TELEGRAM_WEBHOOK = 'telegram.webhook';

function isEndpoint(value: unknown): value is Endpoint {
  return typeof value === 'object' && value !== null && 'id' in value && 'method' in value && 'path' in value && 'responses' in value;
}

async function loadEndpoints(): Promise<readonly Endpoint[]> {
  const out: Endpoint[] = [];
  for (const domain of DOMAINS) {
    const mod: unknown = await import(`./${domain}/index.ts`);
    const list: unknown = typeof mod === 'object' && mod !== null && 'endpoints' in mod ? mod.endpoints : undefined;
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Error(`${domain}: endpoints is not an array`);
    for (const e of list as unknown[]) {
      if (!isEndpoint(e)) throw new Error(`${domain}: not an endpoint`);
      out.push(e);
    }
  }
  return out;
}

const ALL = await loadEndpoints();

describe('domains', () => {
  it('has exactly the directories of the brief, each with an index.ts', () => {
    const dirs = readdirSync(SRC).filter((n) => statSync(join(SRC, n)).isDirectory()).sort();
    expect(dirs).toEqual([...DOMAINS].sort());
    for (const d of DOMAINS) expect(statSync(join(SRC, d, 'index.ts')).isFile()).toBe(true);
  });

  it('imports other domains only through common, and common imports no domain', () => {
    const offenders: string[] = [];
    for (const d of DOMAINS) {
      for (const f of readdirSync(join(SRC, d))) {
        if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue;
        const source = readFileSync(join(SRC, d, f), 'utf8');
        for (const m of source.matchAll(/from '(\.\.\/[^']+)'/g)) {
          const target = m[1] ?? '';
          const intoCommon = target.startsWith('../common/');
          if (d === 'common' || !intoCommon) offenders.push(`${d}/${f} -> ${target}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('endpoint table (method, path, auth, scopes, statuses, flags, schemas of every endpoint)', () => {
  it('matches the reviewed table row by row', () => {
    expect(ALL.map(tableRow)).toEqual(ENDPOINT_TABLE);
  });
  it('has unique ids and unique method + path', () => {
    expect(new Set(ALL.map((e) => e.id)).size).toBe(ALL.length);
    expect(new Set(ALL.map((e) => `${e.method} ${e.path}`)).size).toBe(ALL.length);
  });
});

describe('POST /incidents/{id}/escalate body (T-232)', () => {
  const escalate = ALL.find((e) => e.id === 'incidents.escalate');
  it('accepts no body, {} and expect_level (an old client keeps working), nothing else', () => {
    expect(escalate).toBeDefined();
    const body = escalate?.body ?? z.never();
    expect(z.safeParse(body, undefined).success).toBe(true);
    expect(z.safeParse(body, {}).success).toBe(true);
    expect(z.safeParse(body, { expect_level: 0 }).success).toBe(true);
    expect(z.safeParse(body, { expect_level: 3 }).success).toBe(true);
    expect(z.safeParse(body, { expect_level: 1_000_000 }).success).toBe(true);
    expect(z.safeParse(body, { expect_level: Number.MAX_SAFE_INTEGER - 1 }).success).toBe(true);
    for (const bad of [{ expect_level: -1 }, { expect_level: 1.5 }, { expect_level: '1' }, { expect_level: null }, { expect_level: Number.MAX_SAFE_INTEGER + 1 }, { level: 1 }, null]) {
      expect(z.safeParse(body, bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
  it('the table row carries the optional body: it is marked and fingerprinted, not empty', () => {
    expect(escalate).toBeDefined();
    expect(escalate === undefined ? '' : tableRow(escalate)).toMatch(/q-b\?[0-9a-f]{8} /);
  });
  it('changing an optional body changes the row; optional and required differ', () => {
    expect(escalate).toBeDefined();
    if (escalate === undefined) return;
    const inner = z.strictObject({ expect_level: z.number().int().min(0).optional() });
    const optional = tableRow({ ...escalate, body: inner.optional() });
    expect(tableRow({ ...escalate, body: z.strictObject({ expect_level: z.number().int().min(1).optional() }).optional() })).not.toBe(optional);
    expect(tableRow({ ...escalate, body: inner })).not.toBe(optional);
    expect(tableRow({ ...escalate, body: inner.nullable() })).not.toBe(optional);
    expect(tableRow({ ...escalate, body: inner.optional() })).toBe(optional);
  });
  it('Incident accepts a large escalation_level (no artificial cap), still not a negative or unsafe one', () => {
    const incident = ALL.find((e) => e.id === 'incidents.get')?.responses[0]?.schema ?? z.never();
    const row = { id: '00000000-0000-4000-8000-000000000001', number: 1, env_id: '00000000-0000-4000-8000-000000000001', root_check_id: null, root_service_id: null, severity: 'critical', status: 'triggered', title: 't', started_at: '2026-01-01T00:00:00.000Z', acked_at: null, acked_by: null, resolved_at: null, escalated: false, manual: false, has_postmortem: false, last_notified_at: null, policy_id: null, escalate_at: null, ai_summary: null, events: [], events_next_cursor: null, alerts: [] };
    expect(z.safeParse(incident, { ...row, escalation_level: 123_456 }).success).toBe(true);
    expect(z.safeParse(incident, { ...row, escalation_level: Number.MAX_SAFE_INTEGER }).success).toBe(true);
    expect(z.safeParse(incident, { ...row, escalation_level: -1 }).success).toBe(false);
    expect(z.safeParse(incident, { ...row, escalation_level: Number.MAX_SAFE_INTEGER + 1 }).success).toBe(false);
  });
  it('Incident carries escalation_level, manual and has_postmortem', () => {
    const shape = Object.keys(rec(nodeOf(ALL.find((e) => e.id === 'incidents.get')?.responses[0]?.schema ?? z.never())?.def['shape']) ?? {});
    expect(shape).toEqual(expect.arrayContaining(['escalation_level', 'manual', 'has_postmortem']));
  });
});

describe('endpoint descriptors', () => {
  it('declare exactly the path placeholders as strict params', () => {
    for (const e of ALL) {
      const node = nodeOf(e.params);
      expect(node?.type, e.id).toBe('object');
      expect(node !== null && isStrictObject(node), `${e.id} params strict`).toBe(true);
      expect(Object.keys(rec(node?.def['shape']) ?? {}).sort(), e.id).toEqual(pathParamNames(e.path).sort());
    }
  });

  it('endpoints without a body accept none and {}, and nothing else', () => {
    for (const e of ALL) {
      if (e.method === 'PATCH' || e.method === 'PUT') continue;
      const noBody = z.safeParse(e.body, undefined).success && z.safeParse(e.body, {}).success;
      if (!noBody) continue; // it has a body (every field optional is possible, but not for a POST that has fields)
      expect(z.safeParse(e.body, { x: 1 }).success, e.id).toBe(false);
      expect(z.safeParse(e.body, null).success, e.id).toBe(false);
    }
    // and the ones that must be bodiless really are
    for (const e of ALL.filter((x) => x.method === 'GET' || x.method === 'DELETE')) {
      expect(z.safeParse(e.body, undefined).success, e.id).toBe(true);
      expect(z.safeParse(e.body, {}).success, e.id).toBe(true);
      expect(z.safeParse(e.body, { a: 1 }).success, e.id).toBe(false);
    }
  });

  it('a 204 has no content and every other response has a schema', () => {
    for (const e of ALL) {
      for (const r of e.responses) {
        expect(r.schema === null, `${e.id} ${r.status}`).toBe(r.status === 204);
      }
    }
  });

  it('public endpoints are public only; session and token endpoints never are', () => {
    for (const e of ALL) {
      const isPublic = e.auth.some((a) => a.kind === 'public');
      expect(isPublic, e.id).toBe(e.path.startsWith('/public/') || e.id.startsWith('auth.') || e.id === 'invites.accept' || e.id === 'invites.preview' || e.id === TELEGRAM_WEBHOOK);
    }
  });

  it('secret-bearing responses are never stored for an Idempotency-Key replay', () => {
    const neverStore = [
      'auth.verifyEmail', 'auth.login', 'auth.mfa', 'auth.oauthCallback', 'invites.accept', 'me.mfa.setup', 'me.mfa.enable',
      'me.pairingCode', 'auth.refresh', 'auth.pairing', 'me.mfa.backupCodes', 'orgs.apiTokens.create', 'agents.create',
      // T-302: the link carries a code that links any Telegram account to the caller until it is used
      'me.telegram.link',
    ];
    for (const id of neverStore) expect(ALL.find((e) => e.id === id)?.storeResponse, id).toBe(false);
    for (const e of ALL) if (!e.idempotent) expect(e.storeResponse, e.id).toBe(false);
  });
});

describe('every descriptor converts to JSON Schema (OpenAPI)', () => {
  it('request schemas (input) and response schemas (output)', () => {
    for (const e of ALL) {
      for (const [name, schema] of [['params', e.params], ['query', e.query], ['body', e.body]] as const) {
        expect(() => z.toJSONSchema(schema, { io: 'input', unrepresentable: 'throw' }), `${e.id} ${name}`).not.toThrow();
      }
      for (const r of e.responses) {
        const schema = r.schema;
        if (schema === null) continue;
        expect(() => z.toJSONSchema(schema, { io: 'output', unrepresentable: 'throw' }), `${e.id} ${String(r.status)}`).not.toThrow();
      }
    }
  });
});

/** Every request schema (params, query, body) and everything inside it. */
function requestSchemas(): { readonly id: string; readonly schema: unknown }[] {
  return ALL.flatMap((e) => [
    { id: `${e.id}.params`, schema: e.params },
    { id: `${e.id}.query`, schema: e.query },
    { id: `${e.id}.body`, schema: e.body },
  ]);
}

const isBoundedString = (n: ReturnType<typeof nodeOf>): boolean =>
  n !== null && (boundsOf(n).maxLength !== undefined || n.def['format'] === 'uuid');

describe('requests are strict and bounded', () => {
  it('reject unknown keys in every object', () => {
    const bad: string[] = [];
    const loose: string[] = [];
    for (const { id, schema } of requestSchemas()) {
      walk(schema, (n, path) => {
        if (n.type === 'object' && !isStrictObject(n)) (id === `${TELEGRAM_WEBHOOK}.body` ? loose : bad).push(`${id} ${path}`);
      });
    }
    expect(bad).toEqual([]);
    // the one exception is really loose (the Update and every object in it), and nothing else is
    expect(loose.length).toBeGreaterThan(0);
  });

  it('bound every string, array, record and number', () => {
    const bad: string[] = [];
    for (const { id, schema } of requestSchemas()) {
      walk(schema, (n, path) => {
        if (n.type === 'string' && !isBoundedString(n) && n.def['format'] !== 'datetime') bad.push(`${id} ${path} string`);
        if (n.type === 'array' && boundsOf(n).maxLength === undefined) bad.push(`${id} ${path} array`);
        if (n.type === 'record') {
          const checks = n.def['checks'];
          // a record keyed by an enum is bounded by the enum; any other needs a key-count check
          const enumKeyed = nodeOf(n.def['keyType'])?.type === 'enum';
          if (!enumKeyed && (!Array.isArray(checks) || checks.length === 0)) bad.push(`${id} ${path} record`);
        }
        if (n.type === 'number') {
          const { max, min } = boundsOf(n);
          const ok = typeof max === 'number' && typeof min === 'number' && Math.abs(max) < Number.MAX_SAFE_INTEGER && Math.abs(min) < Number.MAX_SAFE_INTEGER;
          if (!ok) bad.push(`${id} ${path} number`);
        }
      });
    }
    expect(bad).toEqual([]);
  });

  it('actually reject an unknown key at runtime', () => {
    for (const e of ALL) {
      const node = nodeOf(e.body);
      if (node?.type !== 'object' || e.id === TELEGRAM_WEBHOOK) continue;
      expect(z.safeParse(e.body, { __unknown_key__: 1 }).success, e.id).toBe(false);
    }
  });

  it('the Telegram Update (the one loose body) takes new fields of the Bot API and drops them; a wrong known field is still refused', () => {
    const webhook = ALL.find((e) => e.id === TELEGRAM_WEBHOOK);
    expect(webhook).toBeDefined();
    const body = webhook?.body ?? z.never();
    const update = {
      update_id: 1,
      new_kind: { x: 1 },
      callback_query: { id: 'q', chat_instance: '1', from: { id: 7001, first_name: 'A', is_bot: false }, message: { message_id: 3, date: 1, chat: { id: -100500, type: 'supergroup', title: 'T' } }, data: 'd' },
    };
    const parsed = z.safeParse(body, update);
    expect(parsed.success).toBe(true);
    expect(JSON.stringify(parsed.data)).not.toMatch(/"(?:new_kind|chat_instance|first_name|title|date)"/);
    for (const bad of [{ update_id: -1 }, { update_id: 2 ** 53 }, { ...update, callback_query: { ...update.callback_query, data: 'x'.repeat(65) } }, {}]) {
      expect(z.safeParse(body, bad).success, JSON.stringify(bad).slice(0, 60)).toBe(false);
    }
  });

  it('the Telegram Update carries a message (T-302: /start <code>), its unknown fields dropped', () => {
    const body = ALL.find((e) => e.id === TELEGRAM_WEBHOOK)?.body ?? z.never();
    const message = { message_id: 5, date: 1, from: { id: 7001, is_bot: false, first_name: 'A', username: 'a' }, chat: { id: 7001, type: 'private', first_name: 'A' }, text: '/start abc', entities: [{ type: 'bot_command' }] };
    const parsed = z.safeParse(body, { update_id: 2, message });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ update_id: 2, message: { message_id: 5, from: { id: 7001, is_bot: false }, chat: { id: 7001, type: 'private' }, text: '/start abc' } });
    // a message without a text or a sender (a photo, a channel-like chat) still parses: the webhook answers it with nothing
    expect(z.safeParse(body, { update_id: 3, message: { message_id: 6, chat: { id: -100, type: 'group' } } }).success).toBe(true);
  });

  // T-302 review r1: before T-302 a message was dropped; a refused update is sent by Telegram again and again and holds up the «Беру»
  // presses of that bot behind it. So a message the webhook cannot read never refuses the update: it is dropped (undefined).
  it('a message out of bounds or malformed never refuses the update: the update is accepted and the message dropped', () => {
    const body = ALL.find((e) => e.id === TELEGRAM_WEBHOOK)?.body ?? z.never();
    const message = { message_id: 5, from: { id: 7001, is_bot: false, language_code: 'ru' }, chat: { id: 7001, type: 'private' }, text: '/start abc' };
    for (const [name, bad] of [
      ['text of 4097 characters', { ...message, text: 'x'.repeat(4097) }],
      ['text of 4097 emoji (zod counts code points)', { ...message, text: '😀'.repeat(4097) }],
      ['chat.type of 21', { ...message, chat: { id: 7001, type: 'x'.repeat(21) } }],
      ['from.language_code of 36', { ...message, from: { id: 7001, language_code: 'x'.repeat(36) } }],
      ['chat id beyond 2^52', { ...message, chat: { id: 2 ** 53, type: 'private' } }],
      ['from.id a string', { ...message, from: { id: 'x' } }],
      ['no chat', { message_id: 5, text: '/start abc' }],
      ['text a number', { ...message, text: 42 }],
      ['a string', 'hello'],
      ['null', null],
      ['an array', [message]],
    ] as const) {
      const parsed = z.safeParse(body, { update_id: 4, message: bad });
      expect(parsed.success, name).toBe(true);
      expect(parsed.data, name).toEqual({ update_id: 4 });
    }
    // the press next to such a message is still read exactly as before (T-301 strictness of callback_query)
    const press = { id: 'q', from: { id: 7001 }, data: 'd' };
    expect(z.safeParse(body, { update_id: 5, message: { ...message, text: 'x'.repeat(5000) }, callback_query: press }).data).toEqual({ update_id: 5, callback_query: press });
    expect(z.safeParse(body, { update_id: 6, message, callback_query: { ...press, data: 'x'.repeat(65) } }).success).toBe(false);
  });
});

describe('responses tolerate additions (mobile clients in the field are older than the server)', () => {
  it('have no strict object anywhere', () => {
    const bad: string[] = [];
    for (const e of ALL) {
      for (const r of e.responses) {
        walk(r.schema, (n, path) => {
          if (n.type === 'object' && isStrictObject(n)) bad.push(`${e.id} ${path}`);
        });
      }
    }
    expect(bad).toEqual([]);
  });

  it('server-emit schemas bound every string and array', () => {
    const bad: string[] = [];
    for (const e of ALL) {
      for (const r of e.responses) {
        walk(r.schema, (n, path) => {
          const exempt = n.def['format'] === 'datetime' || n.def['format'] === 'email' || n.def['format'] === 'url';
          if (n.type === 'string' && !isBoundedString(n) && !exempt) bad.push(`${e.id} ${path} string`);
          if (n.type === 'array' && boundsOf(n).maxLength === undefined) bad.push(`${e.id} ${path} array`);
        });
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('teams on an invite (T-249, Q-62 9)', () => {
  const invite = { email: 'new@example.com', role: 'viewer' } as const;
  const twenty = Array.from({ length: MAX_TEAMS }, (_, i) => `team ${i}`);
  const answered = {
    id: '00000000-0000-4000-8000-000000000001',
    email: 'new@example.com',
    role: 'viewer',
    env_scope: null,
    expires_at: '2026-12-22T10:00:00.000Z',
    accepted_at: null,
  };

  it('the body takes no teams (an old client), none, up to 20 labels, repeats and any letters', () => {
    for (const body of [invite, { ...invite, teams: [] }, { ...invite, teams: twenty }, { ...invite, teams: ['SRE', 'SRE'] }, { ...invite, teams: ['Платформа', ' a b '] }]) {
      expect(orgsInvitesCreate.body.safeParse(body).success, JSON.stringify(body)).toBe(true);
    }
  });

  it('the body refuses 21 labels, an empty, blank or 81-character label, a label that is no text, and null', () => {
    const bad: unknown[] = [[...twenty, 'one more'], [''], [' \t'], ['к'.repeat(81)], ['ok', 7], ['ok', null], null, 'SRE', [['SRE']], ['a\u0000b']];
    for (const teams of bad) expect(InviteRequest.safeParse({ ...invite, teams }).success, JSON.stringify(teams)).toBe(false);
    expect(InviteRequest.safeParse({ ...invite, teams: ['к'.repeat(80)] }).success).toBe(true);
  });

  it('an invite and a member PATCH use one schema of teams, and answers one bound', () => {
    expect(InviteRequest.shape.teams.unwrap()).toBe(TeamsInput);
    expect(UpdateMemberRequest.shape.teams.unwrap()).toBe(TeamsInput);
    expect(Invite.shape.teams).toBe(Member.shape.teams);
    expect(InvitePreview.shape.teams).toBe(Member.shape.teams);
  });

  it('an invite and the preview always answer their teams', () => {
    expect(Invite.safeParse({ ...answered, teams: ['SRE'] }).success).toBe(true);
    expect(Invite.safeParse(answered).success).toBe(false);
    expect(Invite.safeParse({ ...answered, teams: [...twenty, 'x'] }).success).toBe(false);
    const preview = { org_name: 'Acme', email: 'new@example.com', role: 'viewer', env_scope: null, inviter_name: null, expires_at: answered.expires_at };
    expect(invitesPreview.response.safeParse({ ...preview, teams: [] }).success).toBe(true);
    expect(invitesPreview.response.safeParse(preview).success).toBe(false);
  });
});

// ---- secrets never appear in a response, a WebSocket event, an agent message, a push or a public page ----
/** One-time issue of a credential the caller must receive: endpoint id -> property names that may carry it. */
const ONE_TIME: Readonly<Record<string, readonly string[]>> = {
  'auth.verifyEmail': ['access_token', 'refresh_token'],
  'auth.login': ['access_token', 'refresh_token', 'mfa_ticket'],
  'auth.mfa': ['access_token', 'refresh_token'],
  'auth.refresh': ['access_token', 'refresh_token'],
  'auth.pairing': ['access_token', 'refresh_token'],
  'me.mfa.backupCodes': ['backup_codes'],
  'auth.oauthCallback': ['access_token', 'refresh_token', 'mfa_ticket'],
  'invites.accept': ['access_token', 'refresh_token'],
  'me.mfa.setup': ['secret', 'otpauth_url'],
  'me.mfa.enable': ['backup_codes'],
  'agents.create': ['token'],
  'orgs.apiTokens.create': ['token'],
  // The ping token of a heartbeat check is part of the URL the owner puts into the job (screen X5). Only the audited reveal
  // carries it (T-209); a read, a creation or a change of the check never does.
  'checks.heartbeatUrl': ['token'],
};

describe('secret values never appear in a response', () => {
  it('no response schema has a property that can carry a secret value', () => {
    const leaks: string[] = [];
    for (const e of ALL) {
      for (const r of e.responses) {
        for (const l of leakedNames(r.schema, ONE_TIME[e.id] ?? [])) leaks.push(`${e.id} ${l}`);
      }
    }
    expect(leaks).toEqual([]);
  });

  it('the detector fires on a schema that leaks (so a clean result means something)', () => {
    const leaking = z.object({ id: z.string().max(5), config: z.object({ password: z.string().max(5) }) });
    expect(leakedNames(leaking, [])).toEqual(['$.config.password']);
    expect(leakedNames(z.object({ db: z.object({ password: SecretRef }) }), [])).toEqual([]);
    // a plain `secret: string` is not a reference: it could hold the value itself
    expect(leakedNames(z.object({ db: z.object({ password: z.object({ secret: z.string().max(5) }) }) }), [])).toEqual(['$.db.password', '$.db.password.secret']);
    expect(leakedNames(z.object({ a: z.object({ secret: z.string().max(500).regex(SECRET_NAME_PATTERN) }) }), [])).toEqual(['$.a.secret']);
    expect(leakedNames(z.object({ blob: z.unknown() }), [])).toEqual(['$.blob (unbounded unknown)']);
    expect(leakedNames(z.object({ blob: z.unknown().refine(() => true) }), [])).toEqual([]);
    expect(leakedNames(z.object({ token: z.string().max(5) }), [])).toEqual(['$.token']);
    expect(leakedNames(z.object({ refresh_token: z.string().max(5) }), [])).toEqual(['$.refresh_token']);
    expect(leakedNames(z.object({ backup_codes: z.array(z.string().max(5)).max(3) }), [])).toEqual(['$.backup_codes']);
    expect(leakedNames(z.object({ headers: z.array(z.object({ k: z.string().max(5), v: z.string().max(5) })).max(3) }), [])).toEqual([]);
  });

  it('the walker refuses a schema kind it does not know instead of skipping it', () => {
    expect(() => walk(z.map(z.string(), z.string()), () => undefined)).toThrow(/unknown node type/);
  });

  it('WebSocket events, agent messages, push payloads carry no secret value', async () => {
    const ws: Record<string, unknown> = await import('./ws/index.ts');
    const agent: Record<string, unknown> = await import('./agent-protocol/index.ts');
    const push: Record<string, unknown> = await import('./push/index.ts');
    expect(leakedNames(ws['WsServerEvent'], [])).toEqual([]);
    expect(leakedNames(agent['ServerToAgent'], [])).toEqual([]);
    expect(leakedNames(agent['AgentToServer'], [])).toEqual([]);
    // the only messages that may hold a value, by design:
    expect(leakedNames(agent['SecretsDeliver'], [])).toEqual(['$.secrets[].value']);
    expect(leakedNames(push['PushData'], [])).toEqual(['$.action_token']);
    expect(leakedNames(push['ApnsPayload'], ['action_token'])).toEqual([]);
  });
});
