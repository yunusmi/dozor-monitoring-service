// The texts of a notice (T-340), read at send time in the scope of the company: the senders (email, push, telegram) call noticeTexts.
// The language is the recipient's (users.locale: exactly 'en' is English, anything else Russian, DECISIONS T-264); a company channel
// has none and gets Russian. Instants are shown in the person's zone (users.timezone), for a company channel in the company zone
// (orgs.timezone). Names (people, schedule, SLO) are read now; a schedule or an SLO deleted meanwhile cancels the notice, a person who is
// no longer a member of the company gets nothing. Texts are built-in only (no tenant template exists for these messages).
import { digestTexts, shiftReminderTexts, sloBurnTexts } from '../digest/render.ts';
import type { Notice, NoticeAbout } from '../core/payload.ts';
import { swapNoticeTexts, type TextLocale, textLocaleOf } from '../core/render.ts';
import type { Query } from '../core/rows.ts';

export interface NoticeTexts {
  readonly status: 'send';
  readonly subject: string;
  /** The facts below the subject (the body of a push, the lines under the bold subject of a Telegram message). */
  readonly body: string;
  /** Plain text of a mail: the subject on its first line, the body below. */
  readonly text: string;
  /** What the notice is about: the event of a push (`oncall.swap.requested`, `digest`, `shift_reminder`, `slo_burn`). */
  readonly event: string;
  /** A burn alert is critical; every other notice is an ordinary message. */
  readonly severity: 'warning' | 'critical';
  /** T-557: the language of the texts (the recipient's; a company channel: Russian), for the words around them in a mail. */
  readonly locale?: TextLocale;
}

export type NoticeTextsResult = NoticeTexts | { readonly status: 'cancel'; readonly reason: string };

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The language and zone of a member of the company, or null when the person is not a member (any more). */
async function personOf(query: Query, orgId: string, userId: string): Promise<{ readonly locale: string | null; readonly timeZone: string } | null> {
  const rows = await query('SELECT u.locale, u.timezone FROM users u JOIN memberships m ON m.user_id = u.id AND m.org_id = $1 WHERE u.id = $2', [orgId, userId]);
  const row = rows[0];
  if (row === undefined) return null;
  return { locale: str(row['locale']), timeZone: str(row['timezone']) ?? 'UTC' };
}

async function orgTimeZone(query: Query, orgId: string): Promise<string> {
  const rows = await query('SELECT timezone FROM orgs WHERE id = $1', [orgId]);
  return str(rows[0]?.['timezone']) ?? 'UTC';
}

/** A name of a row of the company, or undefined when the row is gone. */
async function nameOf(query: Query, table: 'schedules' | 'slos', orgId: string, id: string): Promise<string | null | undefined> {
  const rows = await query(`SELECT name FROM ${table} WHERE org_id = $1 AND id = $2`, [orgId, id]);
  const row = rows[0];
  return row === undefined ? undefined : str(row['name']);
}

/** users.name of the people of a swap (members of the company only; anybody else stays without a name). */
async function namesOf(query: Query, orgId: string, ids: readonly string[]): Promise<Map<string, string | null>> {
  const rows = await query('SELECT u.id, u.name FROM users u JOIN memberships m ON m.user_id = u.id AND m.org_id = $1 WHERE u.id = ANY ($2::uuid[])', [orgId, ids]);
  return new Map(rows.map((row) => [String(row['id']), str(row['name'])]));
}

/** The subject and text of a notice for its recipient, or why it is not sent any more. */
export async function noticeTexts(query: Query, orgId: string, notice: Notice): Promise<NoticeTextsResult> {
  const { target } = notice;
  let locale: string | null | undefined;
  let timeZone: string;
  if (target.type === 'contact') {
    const person = await personOf(query, orgId, target.userId);
    if (person === null) return { status: 'cancel', reason: 'recipient_gone' };
    locale = person.locale;
    timeZone = person.timeZone;
  } else {
    // a company channel: Russian (no person, no language), the zone of the company
    locale = undefined;
    timeZone = await orgTimeZone(query, orgId);
  }
  const texts = await textsOf(query, orgId, notice.about, { locale, timeZone });
  return texts.status === 'send' ? { ...texts, locale: textLocaleOf(locale) } : texts;
}

/** Subject, body and text from built-in texts whose first line is the subject (swap, reminder, burn). */
function headed(texts: { readonly subject: string; readonly text: string }): { readonly subject: string; readonly body: string; readonly text: string } {
  return { subject: texts.subject, body: texts.text.split('\n').slice(1).join('\n'), text: texts.text };
}

/** The digest text has no subject line: the mail and the chat get it on top, separated by an empty line like its blocks. */
function digestOf(texts: { readonly subject: string; readonly text: string }): { readonly subject: string; readonly body: string; readonly text: string } {
  return { subject: texts.subject, body: texts.text, text: `${texts.subject}\n\n${texts.text}` };
}

async function textsOf(query: Query, orgId: string, about: NoticeAbout, to: { readonly locale: string | null | undefined; readonly timeZone: string }): Promise<NoticeTextsResult> {
  switch (about.source) {
    case 'oncall_swap': {
      const scheduleName = await nameOf(query, 'schedules', orgId, about.scheduleId);
      if (scheduleName === undefined) return { status: 'cancel', reason: 'schedule_gone' };
      const names = await namesOf(query, orgId, [about.fromUserId, about.toUserId]);
      const texts = swapNoticeTexts({
        event: about.event,
        toRequester: about.userId === about.fromUserId,
        scheduleName,
        fromName: names.get(about.fromUserId) ?? null,
        toName: names.get(about.toUserId) ?? null,
        startsAtMs: about.startsAt,
        endsAtMs: about.endsAt,
        timeZone: to.timeZone,
        locale: to.locale,
      });
      return { status: 'send', ...headed(texts), event: about.event, severity: 'warning' };
    }
    case 'digest':
      return { status: 'send', ...digestOf(digestTexts(about, to.locale)), event: 'digest', severity: 'warning' };
    case 'shift_reminder': {
      const scheduleName = await nameOf(query, 'schedules', orgId, about.scheduleId);
      if (scheduleName === undefined) return { status: 'cancel', reason: 'schedule_gone' };
      const texts = shiftReminderTexts({ reminder: about, scheduleName, timeZone: to.timeZone, locale: to.locale });
      return { status: 'send', ...headed(texts), event: 'shift_reminder', severity: 'warning' };
    }
    case 'slo_burn': {
      const sloName = await nameOf(query, 'slos', orgId, about.sloId);
      if (sloName === undefined) return { status: 'cancel', reason: 'slo_gone' };
      return { status: 'send', ...headed(sloBurnTexts({ burn: about, sloName, timeZone: to.timeZone, locale: to.locale })), event: 'slo_burn', severity: 'critical' };
    }
  }
}
