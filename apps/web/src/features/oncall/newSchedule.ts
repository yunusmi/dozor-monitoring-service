// The form of a new schedule (`POST /schedules`): the draft as typed, what is wrong with it (the same rules the server applies: the
// contract, core validateSchedule, Q-32 anchor on the handoff weekday, Q-40 one person never on both layers), the input to send, and
// what a refusal of the server says about which field. Pure: the dialog only draws it.
import { CreateScheduleRequest, MAX_LAYER_MEMBERS } from './contract';
import { DAY } from '@dozor/core/oncall';
import type { LayerKind } from '@dozor/core/oncall';
import { isApiError } from '../../app/public';
import type { MessageKey } from './messages';
import { isoWeekday, localDay, orderProblem } from './model';
import { createScheduleBody, type NewScheduleInput, type ScheduleRow } from './source';

export const NAME_MAX = 120;
export const TEAM_MAX = 80;
export const ROTATION_MAX = 365;
export const OFFSET_MAX = 365;
export { MAX_LAYER_MEMBERS };

export interface ScheduleDraft {
  readonly name: string;
  readonly team: string;
  readonly timezone: string;
  /** ISO weekday 1..7. */
  readonly handoffDow: number;
  readonly handoffTime: string;
  /** `YYYY-MM-DD`. */
  readonly anchorDate: string;
  /** As typed: whole days. */
  readonly rotationDays: string;
  readonly primary: readonly string[];
  readonly reserve: boolean;
  readonly reserveMembers: readonly string[];
  /** As typed: whole days the reserve lags the primary. */
  readonly offsetDays: string;
  /** "Only Critical" in a local window of the schedule zone (the primary layer). */
  readonly night: boolean;
  readonly nightFrom: string;
  readonly nightTo: string;
}

export type DraftField = 'name' | 'team' | 'timezone' | 'handoffDow' | 'handoffTime' | 'anchorDate' | 'rotationDays' | 'primary' | 'reserveMembers' | 'offsetDays' | 'night';

const mod = (a: number, n: number): number => ((a % n) + n) % n;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Local day number (days since 1970-01-01) of a `YYYY-MM-DD`; null when it is not a calendar date from 1970 on. */
export function dayOfDate(date: string): number | null {
  const m = DATE.exec(date);
  if (m === null) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  if (y < 1970 || back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return ms / DAY;
}

const dateOfDay = (day: number): string => new Date(day * DAY).toISOString().slice(0, 10);

/**
 * The latest handoff weekday on or before today in the zone: the first person of the list is on call from the last handoff. Null when
 * the zone is not usable.
 */
export function lastHandoffDate(now: number, timeZone: string, handoffDow: number): string | null {
  try {
    const today = localDay(now, timeZone);
    return dateOfDay(today - mod(isoWeekday(today) - handoffDow, 7));
  } catch {
    return null;
  }
}

/** A whole number of days in [min, max] as typed ("7", not "7.5", "", "1e1" or "007"); null otherwise. */
export function wholeDays(raw: string, min: number, max: number): number | null {
  const s = raw.trim();
  if (!/^(0|[1-9]\d{0,2})$/.test(s)) return null;
  const n = Number(s);
  return n >= min && n <= max ? n : null;
}

const FALLBACK_ZONES: readonly string[] = ['Europe/Moscow', 'Europe/Kaliningrad', 'Europe/Samara', 'Asia/Yekaterinburg', 'Asia/Novosibirsk', 'Asia/Vladivostok', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'UTC'];

/** The zones to choose from: every zone the browser knows (a short list in an old one), the current one first when it is not listed. */
export function zoneOptions(current: string): readonly string[] {
  let all: readonly string[] = FALLBACK_ZONES;
  try {
    const listed = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
    if (listed.length > 0) all = listed;
  } catch {
    // an old browser: the short list
  }
  return current === '' || all.includes(current) ? all : [current, ...all];
}

export function validZone(timeZone: string): boolean {
  if (timeZone === '' || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export type DraftProblems = Partial<Record<DraftField, MessageKey>>;

export interface DraftCheck {
  /** Field by field. */
  readonly fields: DraftProblems;
  /** A problem of the whole draft (Q-40, a schedule core cannot compute); checked only when every field is fine. */
  readonly whole: MessageKey | null;
  /** What to send when there is no problem at all. */
  readonly input: NewScheduleInput | null;
}

/** The input as it would be sent; numbers that do not parse become NaN (never sent: `checkDraft` refuses them first). */
function inputOf(d: ScheduleDraft): NewScheduleInput {
  const rotation = wholeDays(d.rotationDays, 1, ROTATION_MAX) ?? Number.NaN;
  const offset = wholeDays(d.offsetDays, 0, OFFSET_MAX) ?? Number.NaN;
  const team = d.team.trim();
  return {
    name: d.name.trim(),
    team: team === '' ? null : team,
    timezone: d.timezone,
    anchorDate: d.anchorDate,
    handoffDow: d.handoffDow,
    handoffTime: d.handoffTime,
    layers: [
      { kind: 'primary', rotationDays: rotation, members: d.primary, offsetDays: 0, restrictions: d.night ? [{ type: 'critical_only', from: d.nightFrom, to: d.nightTo }] : null },
      ...(d.reserve ? [{ kind: 'secondary' as const, rotationDays: rotation, members: d.reserveMembers, offsetDays: offset, restrictions: null }] : []),
    ],
  };
}

/** The field of a contract path of the request body (`layers.1.members.0`). */
function fieldOfPath(path: readonly PropertyKey[], layers: readonly LayerKind[]): DraftField | null {
  const [head, index, sub] = path;
  switch (head) {
    case 'name':
      return 'name';
    case 'team':
      return 'team';
    case 'timezone':
      return 'timezone';
    case 'anchor_date':
      return 'anchorDate';
    case 'handoff_dow':
      return 'handoffDow';
    case 'handoff_time':
      return 'handoffTime';
    case 'layers':
      return typeof index === 'number' ? layerField(layers[index], typeof sub === 'string' ? sub : '') : null;
    default:
      return null;
  }
}

function layerField(kind: LayerKind | undefined, sub: string): DraftField | null {
  if (kind === undefined) return null;
  if (sub === 'members') return kind === 'primary' ? 'primary' : 'reserveMembers';
  if (sub === 'rotation_days') return 'rotationDays';
  if (sub === 'offset_days') return kind === 'secondary' ? 'offsetDays' : null;
  if (sub === 'restrictions') return kind === 'primary' ? 'night' : null;
  return null;
}

/**
 * Is the draft ready to send? Field checks first (each with its own words); then, as the last gate, the contract of the request
 * (anything it still refuses marks its field); then core: Q-32 and the other config rules, and Q-40 over the next ORDER_CHECK_DAYS from
 * `now`. A new schedule has no overrides and no vacations, so the Q-40 check sees what the server sees: it blocks.
 */
export function checkDraft(d: ScheduleDraft, known: ReadonlySet<string>, now: number): DraftCheck {
  const fields: DraftProblems = {};
  const name = d.name.trim();
  if (name === '') fields.name = 'create_name';
  else if (Array.from(name).length > NAME_MAX) fields.name = 'create_nameLong';
  if (d.team.trim().length > TEAM_MAX) fields.team = 'create_team';
  const zoneOk = validZone(d.timezone);
  if (!zoneOk) fields.timezone = 'create_zone';
  if (!Number.isInteger(d.handoffDow) || d.handoffDow < 1 || d.handoffDow > 7) fields.handoffDow = 'create_day';
  if (!CLOCK.test(d.handoffTime)) fields.handoffTime = 'create_time';
  const anchor = dayOfDate(d.anchorDate);
  if (anchor === null) fields.anchorDate = 'create_anchor';
  else if (fields.handoffDow === undefined && isoWeekday(anchor) !== d.handoffDow) fields.anchorDate = 'create_anchorDay';
  if (wholeDays(d.rotationDays, 1, ROTATION_MAX) === null) fields.rotationDays = 'create_rotation';
  const members = (list: readonly string[]): MessageKey | undefined => {
    if (list.length === 0) return 'create_members';
    if (list.length > MAX_LAYER_MEMBERS) return 'create_membersMany';
    return list.every((id) => known.has(id)) ? undefined : 'create_membersUnknown';
  };
  const primary = members(d.primary);
  if (primary !== undefined) fields.primary = primary;
  if (d.reserve) {
    const reserve = members(d.reserveMembers);
    if (reserve !== undefined) fields.reserveMembers = reserve;
    if (wholeDays(d.offsetDays, 0, OFFSET_MAX) === null) fields.offsetDays = 'create_offset';
  }
  if (d.night && (!CLOCK.test(d.nightFrom) || !CLOCK.test(d.nightTo))) fields.night = 'create_time';
  else if (d.night && d.nightFrom === d.nightTo) fields.night = 'create_nightSame';
  if (Object.keys(fields).length > 0) return { fields, whole: null, input: null };

  const input = inputOf(d);
  const layers = input.layers.map((l) => l.kind);
  const contract = CreateScheduleRequest.safeParse(createScheduleBody(input));
  // The ids of people are the ones GET /orgs/{org}/members gave (counted and checked against that list above): their shape is the
  // server's business, and it refuses one it does not know at its own field (400 at body.layers[i].members[j]).
  const issue = contract.success ? undefined : contract.error.issues.find((i) => !(i.path[0] === 'layers' && i.path[2] === 'members' && typeof i.path[3] === 'number'));
  if (issue !== undefined) {
    const field = fieldOfPath(issue.path, layers);
    return field === null ? { fields, whole: 'createInvalid', input: null } : { fields: { [field]: 'createInvalidField' }, whole: null, input: null };
  }
  const row: ScheduleRow = {
    id: 'new',
    name: input.name,
    team: input.team,
    timezone: input.timezone,
    anchorDate: input.anchorDate,
    handoffDow: input.handoffDow,
    handoffTime: input.handoffTime,
    layers: input.layers.map((l) => ({ kind: l.kind, rotationDays: l.rotationDays, members: l.members, offsetDays: l.offsetDays, ...(l.restrictions === null ? {} : { restrictions: l.restrictions }) })),
  };
  let problem: ReturnType<typeof orderProblem>;
  try {
    problem = orderProblem(row, [], [], 'primary', input.layers[0]?.members ?? [], now);
  } catch {
    problem = 'invalidSchedule';
  }
  if (problem === 'samePerson') return { fields, whole: 'create_samePerson', input: null };
  if (problem === 'invalidSchedule') return { fields, whole: 'createInvalid', input: null };
  return { fields, whole: null, input };
}

/** What the form says about a refused `POST /schedules`. */
export interface CreateFailure {
  /** The banner of the form. */
  readonly key: MessageKey;
  /** The field the server named, with its own text; null: the banner only. */
  readonly field: { readonly name: DraftField; readonly key: MessageKey } | null;
  /** The list must be read again (the schedule may have been created). */
  readonly refresh: boolean;
}

/**
 * The field a server path names, given the kinds of the layers in the order they were sent. The controller writes indexes in brackets
 * (`body.layers[1].members[0]`), the validation pipe of the contract may write them as segments (`body.layers.1.members.0`): both.
 */
export function fieldOfServer(field: string | undefined, layers: readonly LayerKind[]): DraftField | null {
  if (field === undefined || field.length > 200 || !field.startsWith('body.')) return null;
  const m = /^layers(?:\[(\d{1,2})\]|\.(\d{1,2}))\.([a-z_]+)(?=$|[.[])/.exec(field.slice(5));
  if (m !== null) return layerField(layers[Number(m[1] ?? m[2])], m[3] ?? '');
  const head = /^[a-z_]+(?=$|[.[])/.exec(field.slice(5))?.[0] ?? '';
  return head === 'layers' ? null : fieldOfPath([head], layers);
}

/**
 * A person the server does not know: the controller names them in brackets (`...members[3]`, unknown_user). The segment form
 * (`...members.3`) comes from the contract pipe, a malformed id: the field is marked, with the generic words.
 */
const UNKNOWN_MEMBER = /\.members\[\d{1,3}\]$/;

/** The refusals of `POST /schedules` (schedules.controller.ts `create`). */
export function createFailure(error: unknown, layers: readonly LayerKind[], mayHaveBeenApplied: (e: unknown) => boolean): CreateFailure {
  if (mayHaveBeenApplied(error)) return { key: 'createMaybe', field: null, refresh: true };
  if (isApiError(error)) {
    switch (error.code) {
      case 'forbidden':
      case 'insufficient_scope':
      case 'env_scope_denied':
        return { key: 'failForbidden', field: null, refresh: false };
      case 'validation_failed': {
        const name = fieldOfServer(error.field, layers);
        if (name === null) return { key: 'createValidation', field: null, refresh: false };
        const people = (name === 'primary' || name === 'reserveMembers') && UNKNOWN_MEMBER.test(error.field ?? '');
        return { key: 'createValidationField', field: { name, key: people ? 'createServerMembers' : 'createServerField' }, refresh: false };
      }
      case 'invalid_state':
        return { key: 'createRefusedSamePerson', field: null, refresh: false };
      case 'limit_reached':
        return { key: 'createLimit', field: null, refresh: false };
      // The key of this action met another request: one still running (in progress) or one with another body, after the user edited the
      // form following an unknown outcome (conflict). Either way a schedule may exist already: the list is read again, as for a 5xx.
      case 'idempotency_conflict':
      case 'idempotency_in_progress':
        return { key: 'createMaybe', field: null, refresh: true };
      default:
        break;
    }
  }
  return { key: 'failGeneric', field: null, refresh: false };
}
