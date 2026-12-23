// The form of the settings of one layer (`PUT /schedules/{id}/layers/{kind}/settings`, T-387): the draft as typed, what is wrong with
// it (the rules the server applies: the contract, core validateSchedule for this layer, Q-40 over the next ORDER_CHECK_DAYS), the input
// to send, and what a refusal of the server says about which field. Pure: the dialog only draws it.
import { scheduleConfigProblems, validateSchedule } from '@dozor/core/oncall';
import type { LayerKind, Restriction } from '@dozor/core/oncall';
import { isApiError } from '../../app/public';
import { LayerSettingsRequest, MAX_RESTRICTIONS } from './contract';
import type { MessageKey } from './messages';
import { patchProblem, toCoreSchedule } from './model';
import { OFFSET_MAX, ROTATION_MAX, wholeDays } from './newSchedule';
import { layerSettingsBody, type LayerRow, type LayerSettingsInput, type OverrideRow, type ScheduleRow, type VacationRow } from './source';

export { MAX_RESTRICTIONS };

/** One "only Critical" window as typed; `key` keeps the inputs of a row when an earlier row is removed. */
export interface WindowDraft {
  readonly key: string;
  readonly from: string;
  readonly to: string;
}

export interface SettingsDraft {
  /** As typed: whole days. */
  readonly rotationDays: string;
  /** As typed: whole days the layer lags (the form shows it for the reserve layer only; the primary keeps what is stored). */
  readonly offsetDays: string;
  readonly windows: readonly WindowDraft[];
}

/** A field of the form: the length, the lag, or the window at an index. */
export type SettingsField = 'rotationDays' | 'offsetDays' | number;

/** The same versions are the same settings: length, lag, and the restrictions in order (type, from, to). */
export function sameSettings(a: LayerSettingsInput, b: LayerSettingsInput): boolean {
  return (
    a.rotationDays === b.rotationDays &&
    a.offsetDays === b.offsetDays &&
    a.restrictions.length === b.restrictions.length &&
    a.restrictions.every((r, i) => {
      const o = b.restrictions[i];
      return o !== undefined && o.type === r.type && o.from === r.from && o.to === r.to;
    })
  );
}

/** The draft of a stored layer: what the form shows when it opens (and again when the stored settings change under it). */
export function draftOf(layer: LayerRow): SettingsDraft {
  return {
    rotationDays: String(layer.rotationDays),
    offsetDays: String(layer.offsetDays),
    windows: (layer.restrictions ?? []).map((r, i) => ({ key: `w${String(i)}`, from: r.from, to: r.to })),
  };
}

/** The shape of a time the contract takes (`HH:MM` or `HH:MM:SS`); whether it is a real time of day is core's check. */
const CLOCK_SHAPE = /^\d{2}:\d{2}(?::\d{2})?$/;
/** A start core takes (a time of day; `24:00` is an end only): when it is fine, a window core refuses is refused for its end. */
const START_OK = /^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;

/** What is wrong with one window, and at which of its two inputs (the error text is attached to that input). */
export interface WindowProblem {
  readonly key: MessageKey;
  readonly at: 'from' | 'to';
}

export interface SettingsContext {
  readonly overrides: readonly OverrideRow[];
  readonly vacations: readonly VacationRow[];
  readonly now: number;
  /** The screen saw every override and the vacations ahead: a Q-40 problem blocks Save; otherwise it warns and the server decides. */
  readonly sure: boolean;
}

export interface SettingsCheck {
  readonly fields: { readonly rotationDays?: MessageKey; readonly offsetDays?: MessageKey; readonly windows: readonly (WindowProblem | undefined)[] };
  /** A problem of the whole draft, checked only when every field is fine; `blocking` disables Save. */
  readonly whole: { readonly key: MessageKey; readonly blocking: boolean } | null;
  /** What to send when no field problem and no blocking problem is left; null otherwise. */
  readonly input: LayerSettingsInput | null;
  /** The input differs from the stored settings (`base`). */
  readonly changed: boolean;
}

/**
 * Is the draft ready to send? Field checks first (each with its own words), then the contract of the request as the last gate, then
 * core: validateSchedule for this layer's settings (a window core cannot use is marked at its row), a schedule core cannot compute,
 * and Q-40 over the next ORDER_CHECK_DAYS with the overrides and vacations the screen knows (blocking only when `sure`).
 */
export function checkSettings(d: SettingsDraft, row: ScheduleRow, kind: LayerKind, base: LayerSettingsInput, ctx: SettingsContext): SettingsCheck {
  // a stored restriction this client cannot read cannot be sent back as the version (nor kept): the form saves nothing
  if (row.layers.find((l) => l.kind === kind)?.restrictionsUnread === true) {
    return { fields: { windows: d.windows.map(() => undefined) }, whole: { key: 'settingsUnreadable', blocking: true }, input: null, changed: false };
  }
  const rotation = wholeDays(d.rotationDays, 1, ROTATION_MAX);
  const offset = wholeDays(d.offsetDays, 0, OFFSET_MAX);
  const windows: (WindowProblem | undefined)[] = d.windows.map((w) => {
    if (!CLOCK_SHAPE.test(w.from)) return { key: 'create_time', at: 'from' };
    return CLOCK_SHAPE.test(w.to) ? undefined : { key: 'create_time', at: 'to' };
  });
  const fields = {
    ...(rotation === null ? { rotationDays: 'create_rotation' as const } : {}),
    ...(offset === null ? { offsetDays: 'create_offset' as const } : {}),
    windows,
  };
  const none = (whole: SettingsCheck['whole'] = null): SettingsCheck => ({ fields, whole, input: null, changed: true });
  if (rotation === null || offset === null || windows.some((w) => w !== undefined)) return none();
  if (d.windows.length > MAX_RESTRICTIONS) return none({ key: 'settingsInvalid', blocking: true });
  const restrictions: Restriction[] = d.windows.map((w) => ({ type: 'critical_only', from: w.from, to: w.to }));
  const input: LayerSettingsInput = { rotationDays: rotation, offsetDays: offset, restrictions };
  if (!LayerSettingsRequest.safeParse(layerSettingsBody(input, base)).success) return none({ key: 'settingsInvalid', blocking: true });

  const index = row.layers.findIndex((l) => l.kind === kind);
  const draft = toCoreSchedule(row, [], [], { kind, settings: input });
  const marked = [...windows];
  // core names a window it cannot use `layers[i].restrictions[j]` (the members are not this form's: their issues are not looked at)
  const prefix = `layers[${String(index)}].restrictions[`;
  for (const issue of validateSchedule(draft, { userIds: new Set(row.layers.flatMap((l) => l.members)) })) {
    if (!issue.path.startsWith(prefix) || !issue.path.endsWith(']')) continue;
    const j = Number(issue.path.slice(prefix.length, -1));
    const w = Number.isInteger(j) ? d.windows[j] : undefined;
    if (w === undefined) continue;
    if (w.from === w.to) marked[j] = { key: 'create_nightSame', at: 'to' };
    else marked[j] = { key: 'create_time', at: START_OK.test(w.from) ? 'to' : 'from' };
  }
  if (marked.some((m) => m !== undefined)) return { fields: { ...fields, windows: marked }, whole: null, input: null, changed: true };
  if (scheduleConfigProblems(draft).length > 0) return none({ key: 'settingsInvalidSchedule', blocking: true });

  const changed = !sameSettings(input, base);
  let problem: ReturnType<typeof patchProblem>;
  try {
    problem = patchProblem(row, ctx.overrides, ctx.vacations, { kind, settings: input }, ctx.now);
  } catch {
    problem = 'invalidSchedule';
  }
  if (problem === 'invalidSchedule') return { fields, whole: { key: 'settingsInvalidSchedule', blocking: true }, input: null, changed };
  if (problem === 'samePerson') {
    // the length and the lag as stored: the windows do not move anybody, the schedule already puts one person on both layers
    const asStored = rotation === base.rotationDays && offset === base.offsetDays;
    let key: MessageKey;
    if (asStored) key = ctx.sure ? 'settingsSamePersonMembers' : 'settingsSamePersonMembersMaybe';
    else key = ctx.sure ? 'settingsSamePerson' : 'settingsSamePersonMaybe';
    return { fields, whole: { key, blocking: ctx.sure }, input: ctx.sure ? null : input, changed };
  }
  return { fields, whole: null, input, changed };
}

/** What the form says about a refused `PUT .../settings`. */
export interface SettingsFailure {
  readonly key: MessageKey;
  /** The field the server named; null: the banner only. */
  readonly field: SettingsField | null;
  /** The data must be read again (it changed, or the change may be stored). */
  readonly refresh: boolean;
}

/**
 * The field of a server path. The controller writes `body.rotation_days`, `body.offset_days`, `body.restrictions[j]`; the validation
 * pipe of the contract may write an index as a segment (`body.restrictions.1`). Anything else names no field of the form.
 */
export function settingsFieldOf(field: string | undefined): SettingsField | null {
  if (field === undefined || field.length > 200) return null;
  if (field === 'body.rotation_days') return 'rotationDays';
  if (field === 'body.offset_days') return 'offsetDays';
  const window = /^body\.restrictions(?:\[(\d{1,2})\]|\.(\d{1,2}))(?=$|[.[])/.exec(field);
  return window === null ? null : Number(window[1] ?? window[2]);
}

/** The refusals of `PUT /schedules/{id}/layers/{kind}/settings` (schedules.controller.ts `settings`). */
export function settingsFailure(error: unknown, mayHaveBeenApplied: (e: unknown) => boolean): SettingsFailure {
  if (mayHaveBeenApplied(error)) return { key: 'failMaybe', field: null, refresh: true };
  if (isApiError(error)) {
    switch (error.code) {
      case 'forbidden':
      case 'insufficient_scope':
      case 'env_scope_denied':
        return { key: 'failForbidden', field: null, refresh: false };
      // somebody changed the settings since this form read them: the refresh brings theirs, the form shows them (and says so)
      case 'conflict':
        return { key: 'settingsConflict', field: null, refresh: true };
      // Q-40 with overrides the screen did not see, too many overrides ahead, a schedule that cannot be computed: data may have changed.
      // `field` `body`: the length and the lag were kept, so Q-40 is the members' (or too many overrides), not this change's
      case 'invalid_state':
        return { key: error.field === 'body' ? 'settingsRefusedMembers' : 'settingsRefused', field: null, refresh: true };
      case 'validation_failed': {
        const field = settingsFieldOf(error.field);
        return { key: field === null ? 'settingsValidationGeneric' : 'settingsValidation', field, refresh: false };
      }
      case 'not_found':
        return { key: 'orderGone', field: null, refresh: true };
      default:
        break;
    }
  }
  return { key: 'failGeneric', field: null, refresh: false };
}
