import {
  MAX_DELAY_MIN,
  MAX_LEVELS,
  MAX_REPEAT_PAUSE_MIN,
  MAX_REPEAT_TIMES,
  MAX_TARGETS_PER_LEVEL,
  OnCallError,
  buildPlan,
  simulate,
  validatePolicy,
  type Issue,
  type Policy,
  type Schedule,
  type Severity,
  type Simulation,
  type Target,
  type ValidationContext,
} from '@dozor/core/oncall';

export { MAX_DELAY_MIN, MAX_LEVELS, MAX_REPEAT_PAUSE_MIN, MAX_REPEAT_TIMES, MAX_TARGETS_PER_LEVEL };
export type { Target };

import { DEFAULT_REPEAT_PAUSE_MIN, MAX_BINDINGS, isAdminRole, isBindingSeverity, isCheckKind } from './contract';

/** Q-19: the pause before a repeat cycle is per policy, 0..1440 minutes (the default is the contract's). */
export { DEFAULT_REPEAT_PAUSE_MIN, MAX_BINDINGS };
/** The delay a new level gets (the prototype's "5 min"). */
export const DEFAULT_DELAY_MIN = 5;
/** The contract's `Name` is 1..120 characters. */
export const MAX_NAME_LENGTH = 120;

/**
 * "Where it applies" (policy_bindings of DATA_MODEL): which incidents the policy is for. A null field is "any". An incident gets the policy
 * of its most specific matching binding (service 4, kind of check 2, severity 1: chooseBinding of @dozor/database/incidents); an incident
 * no binding of any policy matches gets the company admins. Values stay text here, so a kind of a newer server is shown, never rewritten.
 */
export interface PolicyBinding {
  readonly serviceId: string | null;
  readonly checkKind: string | null;
  readonly severity: string | null;
}

/** A saved policy as the screen holds it. `editable: false` = it holds something this client does not understand (a newer server): it is shown, never rewritten. */
export interface PolicyRow {
  readonly id: string;
  /** Bumped by the server on every change; an older server does not send it (read as 0). */
  readonly version: number;
  readonly name: string;
  readonly repeatTimes: number;
  readonly repeatPauseMin: number;
  readonly levels: readonly { readonly delayMin: number; readonly targets: readonly Target[] }[];
  readonly bindings: readonly PolicyBinding[];
  readonly editable: boolean;
}

export interface PolicyWrite {
  readonly name: string;
  readonly repeatTimes: number;
  readonly repeatPauseMin: number;
  readonly levels: readonly { readonly delayMin: number; readonly targets: readonly Target[] }[];
  /** The whole list: the server replaces the bindings with it (an empty list = the policy applies nowhere). */
  readonly bindings: readonly PolicyBinding[];
}

/** `role`: of the company (owner, admin, engineer, viewer); the admins are the ones paged when nobody is on call. */
export interface PersonOption { readonly id: string; readonly name: string; readonly role: string }
export interface ChannelOption { readonly id: string; readonly name: string; readonly type: string; readonly enabled: boolean }
export interface ScheduleOption {
  readonly id: string;
  readonly name: string;
  /** The schedule as the engine reads it: the SAME object the simulation resolves people from. */
  readonly schedule: Schedule;
}
export interface ServiceOption { readonly id: string; readonly name: string }
export interface Directory {
  readonly people: readonly PersonOption[];
  readonly schedules: readonly ScheduleOption[];
  readonly channels: readonly ChannelOption[];
  /** The services a binding may name. */
  readonly services: readonly ServiceOption[];
}

// ---- the draft: what the form edits (numbers stay text until they are checked, so an empty field is not a silent 0)

export interface LevelDraft {
  readonly key: string;
  readonly delayMin: string;
  readonly targets: readonly Target[];
}

export interface BindingDraft extends PolicyBinding {
  readonly key: string;
}

export interface PolicyDraft {
  readonly name: string;
  readonly repeatTimes: string;
  readonly repeatPauseMin: string;
  readonly levels: readonly LevelDraft[];
  readonly bindings: readonly BindingDraft[];
  /**
   * The person said in so many words that the policy applies nowhere for now. Neither the spec nor the API decides whether a policy may
   * have no bindings (the contract allows an empty list): the editor never saves an empty list without this explicit choice. Not part of
   * the write; it starts false on every open, also for a policy saved without bindings.
   */
  readonly appliesNowhere: boolean;
}

let counter = 0;
export function levelKey(): string {
  counter += 1;
  return `lv-${String(counter)}`;
}

let bindingCounter = 0;
export function bindingKey(): string {
  bindingCounter += 1;
  return `bd-${String(bindingCounter)}`;
}

/** A new binding: every field "any" until the person narrows it. */
export function newBinding(): BindingDraft {
  return { key: bindingKey(), serviceId: null, checkKind: null, severity: null };
}

export function emptyDraft(): PolicyDraft {
  return {
    name: '',
    repeatTimes: '2',
    repeatPauseMin: String(DEFAULT_REPEAT_PAUSE_MIN),
    levels: [{ key: levelKey(), delayMin: String(DEFAULT_DELAY_MIN), targets: [] }],
    bindings: [],
    appliesNowhere: false,
  };
}

export function draftOf(row: PolicyRow): PolicyDraft {
  const last = row.levels.length - 1;
  return {
    name: row.name,
    repeatTimes: String(row.repeatTimes),
    repeatPauseMin: String(row.repeatPauseMin),
    // the last level has no delay (the server stores 0); if it moves up, it needs a real one. A stored value of any other level stays as it is (a 0 there is shown as the error it is)
    levels: row.levels.map((lv, i) => ({ key: levelKey(), delayMin: i === last && lv.delayMin === 0 ? String(DEFAULT_DELAY_MIN) : String(lv.delayMin), targets: lv.targets })),
    bindings: row.bindings.map((b) => ({ key: bindingKey(), serviceId: b.serviceId, checkKind: b.checkKind, severity: b.severity })),
    appliesNowhere: false,
  };
}

/** A whole number written in digits, else NaN (so validation reports it; an empty text is never 0). */
export function wholeNumber(text: string): number {
  const s = text.trim();
  return /^\d{1,9}$/.test(s) ? Number(s) : Number.NaN;
}

/** The write the server gets. The last level stores a delay of 0 (R2 and the prototype). */
export function writeOf(draft: PolicyDraft): PolicyWrite {
  const last = draft.levels.length - 1;
  return {
    name: draft.name.trim(),
    repeatTimes: wholeNumber(draft.repeatTimes),
    repeatPauseMin: wholeNumber(draft.repeatPauseMin),
    levels: draft.levels.map((lv, i) => ({ delayMin: i === last ? 0 : wholeNumber(lv.delayMin), targets: lv.targets })),
    bindings: draft.bindings.map((b) => ({ serviceId: b.serviceId, checkKind: b.checkKind, severity: b.severity })),
  };
}

/** The engine's policy; the SAME shape the server validates and plans. `id` and `version` are the saved ones (a new policy is "new" / 1). */
export function enginePolicy(draft: PolicyDraft, id: string, version: number): Policy {
  const w = writeOf(draft);
  return { id, version, repeatTimes: w.repeatTimes, levels: w.levels.map((lv) => ({ delayMin: lv.delayMin, targets: lv.targets })) };
}

export function isDirty(draft: PolicyDraft, saved: PolicyDraft): boolean {
  return JSON.stringify(writeOf(draft)) !== JSON.stringify(writeOf(saved));
}

// ---- validation: validatePolicy of @dozor/core (the server's) plus what is about the name and the pause

export interface Problem {
  /** `levels[2].targets` and the like, the path of the engine's issues. */
  readonly path: string;
  readonly code: string;
}

export function validationContext(dir: Directory): ValidationContext {
  return {
    userIds: new Set(dir.people.map((p) => p.id)),
    channelIds: new Set(dir.channels.map((c) => c.id)),
    schedules: new Map(dir.schedules.map((s) => [s.id, new Set(s.schedule.layers.map((l) => l.kind))])),
  };
}

export function problemsOf(draft: PolicyDraft, dir: Directory, id = 'new', version = 1): Problem[] {
  const out: Problem[] = [];
  const name = draft.name.trim();
  if (name === '') out.push({ path: 'name', code: 'name_required' });
  else if (name.length > MAX_NAME_LENGTH) out.push({ path: 'name', code: 'name_long' });
  const pause = wholeNumber(draft.repeatPauseMin);
  if (!Number.isInteger(pause) || pause < 0 || pause > MAX_REPEAT_PAUSE_MIN) out.push({ path: 'repeatPauseMin', code: 'pause_out_of_range' });
  const issues: readonly Issue[] = validatePolicy(enginePolicy(draft, id, version), validationContext(dir));
  return [...out, ...issues];
}

/** The identity of a binding: the server refuses the same one twice in a policy (`duplicateBinding` of the API). */
export function bindingIdentity(b: PolicyBinding): string {
  return JSON.stringify([b.serviceId, b.checkKind, b.severity]);
}

/**
 * What the server would refuse in the bindings (a service it does not know, the same binding twice, more than the contract's 100, a kind
 * or severity outside the contract), plus the editor's own rule: no bindings only by the explicit "applies nowhere" choice. Kept apart from
 * problemsOf: the simulation does not depend on where the policy applies.
 */
export function bindingProblemsOf(draft: PolicyDraft, dir: Directory): Problem[] {
  const out: Problem[] = [];
  if (draft.bindings.length === 0 && !draft.appliesNowhere) out.push({ path: 'bindings', code: 'bindings_none' });
  if (draft.bindings.length > MAX_BINDINGS) out.push({ path: 'bindings', code: 'bindings_too_many' });
  const services = new Set(dir.services.map((s) => s.id));
  const seen = new Set<string>();
  draft.bindings.forEach((b, i) => {
    const path = `bindings[${String(i)}]`;
    if ((b.checkKind !== null && !isCheckKind(b.checkKind)) || (b.severity !== null && !isBindingSeverity(b.severity))) out.push({ path, code: 'binding_bad_value' });
    if (b.serviceId !== null && !services.has(b.serviceId)) out.push({ path, code: 'binding_unknown_service' });
    const id = bindingIdentity(b);
    if (seen.has(id)) out.push({ path, code: 'binding_duplicate' });
    seen.add(id);
  });
  return out;
}

export function bindingIndexOf(path: string): number | null {
  const m = /^bindings\[(\d+)\]/.exec(path);
  return m?.[1] === undefined ? null : Number(m[1]);
}

export function levelIndexOf(path: string): number | null {
  const m = /^levels\[(\d+)\]/.exec(path);
  return m?.[1] === undefined ? null : Number(m[1]);
}

export function targetIndexOf(path: string): number | null {
  const m = /\.targets\[(\d+)\]/.exec(path);
  return m?.[1] === undefined ? null : Number(m[1]);
}

// ---- simulation: the engine's `simulate`, never a copy of it

export type SimulationResult =
  | { readonly kind: 'ok'; readonly simulation: Simulation }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'failed' };

/** Q-40: one person is never primary and reserve at once; when nobody is on call the company admins (the owner and the admins) are paged. */
export function simulationContext(dir: Directory, severity: Severity) {
  const admins = dir.people.filter((p) => isAdminRole(p.role)).map((p) => p.id);
  return { schedules: Object.fromEntries(dir.schedules.map((s) => [s.id, s.schedule])), severity, onNobody: 'notify_admins' as const, admins };
}

export function runSimulation(draft: PolicyDraft, dir: Directory, startedAt: number, severity: Severity, id = 'new', version = 1): SimulationResult {
  if (problemsOf(draft, dir, id, version).length > 0) return { kind: 'invalid' };
  const policy = enginePolicy(draft, id, version);
  const options = { repeatPauseMin: wholeNumber(draft.repeatPauseMin) };
  const ctx = simulationContext(dir, severity);
  try {
    const simulation = simulate(policy, startedAt, options, ctx);
    return { kind: 'ok', simulation };
  } catch (error) {
    if (error instanceof OnCallError) return { kind: 'failed' };
    throw error;
  }
}

// ---- the cross-check with the server's own simulation

function targetKey(t: Target): string {
  return t.type === 'user' ? `u:${t.userId}` : t.type === 'channel' ? `c:${t.channelId}` : `s:${t.scheduleId}:${t.layer}`;
}

/** The engine's plan for a saved policy, in the shape the server's simulate answers: [{at, targets}]. */
export function localSteps(draft: PolicyDraft, startedAt: number, id: string): readonly { readonly at: number; readonly targets: readonly Target[] }[] {
  const options = { repeatPauseMin: wholeNumber(draft.repeatPauseMin) };
  return buildPlan(enginePolicy(draft, id, 1), startedAt, options).map((s) => ({ at: s.at, targets: s.targets }));
}

/** Same steps, same instants, same recipients per step (order of recipients does not matter). */
export function sameSteps(a: readonly { readonly at: number; readonly targets: readonly Target[] }[], b: readonly { readonly at: number; readonly targets: readonly Target[] }[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((s, i) => {
    const o = b[i];
    if (o === undefined || o.at !== s.at) return false;
    const x = s.targets.map(targetKey).sort();
    const y = o.targets.map(targetKey).sort();
    return x.length === y.length && x.every((k, j) => k === y[j]);
  });
}
