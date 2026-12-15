// A press of «Беру»: the ack of the incident as the linked person, the same rules as POST /incidents/{id}/ack (incidents module).
//  1. the callback data is decoded (@dozor/crypto telegram-callback, T-301: signed under the keyring; a T-053 button only with the
//     LEGACY keys of TELEGRAM_CALLBACK_KEYS); a button of a chat of the company is verified at once (no database), a personal one only
//     in its private chat (from = chat) and against the person found in step 2. Anything that does not verify does nothing at all.
//  1a. the bot of the webhook path (T-301): a company bot's path `/webhook/<channel id>` must name a telegram channel of the company of
//     the button, else the press is refused as invalid (a bot token shared with a channel of another company, or a stale webhook of a
//     deleted channel, never acks anything). Any telegram channel of the company passes, enabled or not: two channels of one company
//     may share one bot, and the last setWebhook of that bot names one of them (README.md, "One bot token on several channels").
//  2. the presser is the member of the company whose VERIFIED telegram contact is the Telegram user id of the press (user_contacts);
//     none: not linked; several (one Telegram account on several Dozor accounts) in a chat of the company: refused as ambiguous.
//  3. in ONE tenant scope (committed by the pipeline after the answer): company KEY SHARE, member read with a share lock, incident
//     FOR NO KEY UPDATE, canChange(member, incidents.ack) with the environments of the company, core acknowledge, one conditional UPDATE
//     with its event (data.source = telegram, shown by the web timeline), audit_log, and the realtime event after COMMIT.
// Audit (T-152, Q-62 answer 5): the entry is written by a recorder of the press, with the person as the actor and the source `telegram`
// (the webhook is a public route that is not audited: the recorder of the request would say `system`/`api`). The diff still names the
// person (`user_id`) and `via: telegram`. acked_by and the event actor are the person.
import { acknowledge, type TransitionResult } from '@dozor/core/incidents';
import { canChange } from '@dozor/core/config';
import { IncidentStatus, Severity } from '@dozor/contracts/common';
import { loadMember } from '@dozor/database/models/core';
import { uuidv7 } from '@dozor/database/client';
import { AuditRecorder } from '../../app/audit.ts';
import { FoundationError, type PublicScopes } from '../../app/index.ts';
import { incidentObject, placeOf } from '../incidents/access.ts';
import { applyDecision } from '../incidents/actions.ts';
import { lockIncident, type Query, shareCompany } from '../incidents/escalate.ts';
import { readIncident } from '../incidents/reads.ts';
import { incidentAudit } from '../incidents/rows.ts';
import { companyEnvIds } from '../services/store.ts';
import type { CommitHook, Realtime } from '../ws/module.ts';
import { type DecodedTelegramCallback, decodeTelegramCallback, verifyTelegramCallback } from '@dozor/crypto/hmac';
import type { Keyring } from '@dozor/crypto/keyring';
import { SHARED_BOT } from './secret.ts';

export type PressResult = 'acked' | 'already' | 'resolved' | 'invalid' | 'not_linked' | 'ambiguous' | 'forbidden' | 'gone';

export interface Press {
  /** The bot of the webhook path: `shared` or the id of a company bot's channel, lower case (secret.ts botOf). */
  readonly bot: string;
  readonly data: string | undefined;
  /** Telegram user id of the presser. */
  readonly fromId: number;
  readonly fromBot: boolean;
  readonly chatId: number | null;
  readonly chatType: string | null;
}

export interface PressDeps {
  readonly scopes: PublicScopes;
  /** The MAC of the buttons (keyring label dozor/v1/mac/telegram-callback). */
  readonly keyring: Keyring;
  /** LEGACY: TELEGRAM_CALLBACK_KEYS, verify only, for the buttons of T-053 workers (settings.ts). */
  readonly legacyKeys: readonly Buffer[];
  readonly now: Date;
  readonly realtime: Realtime;
  readonly hook: CommitHook;
}

/** At most this many accounts are read for one Telegram user (more is a sign of abuse, not of a team). */
const MAX_LINKED = 5;

/** What is checked before the database: the form of the button, a chat button's MAC, a personal button's private chat. */
export function precheck(press: Press, deps: Pick<PressDeps, 'keyring' | 'legacyKeys'>): DecodedTelegramCallback | null {
  if (press.fromBot || !Number.isSafeInteger(press.fromId) || press.fromId <= 0) return null;
  const decoded = decodeTelegramCallback(press.data);
  if (decoded === null) return null;
  if (decoded.kind === 'chat') return verifyTelegramCallback(deps.keyring, decoded, null, deps.legacyKeys) ? decoded : null;
  return press.chatType === 'private' && press.chatId === press.fromId ? decoded : null;
}

/** Step 1a: the bot of the path belongs to the company of the button (the shared bot belongs to every company). */
async function botOfCompany(query: Query, orgId: string, bot: string): Promise<boolean> {
  if (bot === SHARED_BOT) return true;
  const rows = await query(`SELECT 1 FROM notification_channels WHERE org_id = $1 AND id = $2 AND type = 'telegram'`, [orgId, bot]);
  return rows.length === 1;
}

export async function pressAck(deps: PressDeps, press: Press): Promise<PressResult> {
  const decoded = precheck(press, deps);
  if (decoded === null) return 'invalid';
  const { orgId, incidentId } = decoded;
  return deps.scopes.tenant(orgId, {}, async (scope) => {
    const { query } = scope;
    if (!(await botOfCompany(query, orgId, press.bot))) return 'invalid';
    const linked = await query(
      `SELECT c.user_id FROM user_contacts c JOIN memberships m ON m.org_id = $1 AND m.user_id = c.user_id
        WHERE c.type = 'telegram' AND c.value = $2 AND c.verified_at IS NOT NULL ORDER BY c.user_id LIMIT ${MAX_LINKED}`,
      [orgId, String(press.fromId)],
    );
    const users = linked.map((row) => String(row['user_id']));
    let userId: string | undefined;
    if (decoded.kind === 'personal') {
      // every candidate is compared, so the time does not tell which one matched
      for (const candidate of users) if (verifyTelegramCallback(deps.keyring, decoded, candidate, deps.legacyKeys)) userId = candidate;
      if (userId === undefined) return users.length === 0 ? 'not_linked' : 'invalid';
    } else {
      if (users.length === 0) return 'not_linked';
      if (users.length > 1) return 'ambiguous';
      userId = users[0];
    }
    if (userId === undefined) return 'not_linked';
    const member = await loadMember(scope, userId, 'share');
    if (member === null) return 'not_linked';
    if (!(await shareCompany(query, orgId))) return 'gone';
    const envIds = await companyEnvIds(scope);
    const locked = await lockIncident(query, orgId, incidentId);
    const before = locked === null ? null : await readIncident(query, orgId, incidentId);
    if (locked === null || before === null) return 'gone';
    const object = incidentObject(await placeOf(query, orgId, locked.incident.envId, locked.incident.rootServiceId), envIds);
    if (!canChange(member, 'incidents.ack', { before: object, after: object }, envIds)) return 'forbidden';
    const decision = withSource(acknowledge(locked.incident, { at: deps.now.getTime(), actorId: userId }));
    const outcome = await applyDecision(query, orgId, decision, uuidv7);
    if (outcome.kind === 'refused') return 'resolved';
    if (outcome.kind === 'invalid') throw new FoundationError(`incident input is invalid: field=${outcome.field} orgId=${orgId} incidentId=${incidentId}`);
    const after = await readIncident(query, orgId, incidentId);
    if (after === null) throw new FoundationError('a locked incident is still there');
    // a repeat is audited too, as the web ack does (incidents controller: `unchanged: already_applied`); it publishes nothing
    const repeat = outcome.kind === 'unchanged';
    await new AuditRecorder('incidents.ack', { type: 'user', id: userId, source: 'telegram' }, null).recordIn(scope, {
      action: 'incidents.ack',
      objectType: 'incident',
      objectId: incidentId,
      envId: String(after['env_id']),
      before: incidentAudit(before),
      after: { ...incidentAudit(after), via: 'telegram', user_id: userId, ...(repeat ? { unchanged: 'already_applied' } : {}) },
    });
    if (repeat) return 'already';
    const data = { incident_id: incidentId, number: Number(after['number']), status: IncidentStatus.parse(after['status']), severity: Severity.parse(after['severity']) };
    deps.realtime.publish(deps.hook, scope, { type: 'incident.acked', org_id: orgId, env_id: String(after['env_id']), at: deps.now.toISOString(), data });
    return 'acked';
  });
}

/** The `acked` event says where the ack came from (the web timeline shows data.source). */
function withSource(decision: TransitionResult): TransitionResult {
  if (decision.kind !== 'changed') return decision;
  return { ...decision, events: decision.events.map((event) => (event.type === 'acked' ? { ...event, data: { ...event.data, source: 'telegram' } } : event)) };
}

/** The toast Telegram shows to the presser (answerCallbackQuery), Russian first, English for an English Telegram. */
const TEXTS: Readonly<Record<'ru' | 'en', Readonly<Record<PressResult, string>>>> = {
  ru: {
    acked: 'Принято: инцидент ваш',
    already: 'Инцидент уже взят',
    resolved: 'Инцидент уже решён',
    invalid: 'Кнопка недействительна',
    not_linked: 'Этот Telegram не подключён к Dozor: подключите его в профиле',
    ambiguous: 'Этот Telegram подключён к нескольким аккаунтам Dozor',
    forbidden: 'Ваша роль не позволяет взять этот инцидент',
    gone: 'Инцидент не найден',
  },
  en: {
    acked: 'Done: the incident is yours',
    already: 'Somebody already took the incident',
    resolved: 'The incident is already resolved',
    invalid: 'This button is not valid',
    not_linked: 'This Telegram is not connected to Dozor: connect it in your profile',
    ambiguous: 'This Telegram is connected to several Dozor accounts',
    forbidden: 'Your role does not allow taking this incident',
    gone: 'Incident not found',
  },
};

export function pressText(result: PressResult, languageCode: string | undefined): string {
  return TEXTS[languageCode?.toLowerCase().startsWith('en') === true ? 'en' : 'ru'][result];
}
