import type { Layer, Schedule } from '@dozor/core/oncall';
import type { useApi } from '../../app/public';
import { createHttpServicesSource } from '../services/source';
import { CLIENT_CHANNEL, CLIENT_MEMBER, CLIENT_POLICY, CLIENT_SCHEDULE, CLIENT_SIMULATION, DEFAULT_REPEAT_PAUSE_MIN, isBindingSeverity, isCheckKind, type CreateWire, type UpdateWire } from './contract';
import { type ChannelOption, type Directory, type PersonOption, type PolicyBinding, type PolicyRow, type PolicyWrite, type ScheduleOption, type ServiceOption, type Target } from './model';

/**
 * API of R2 = `packages/contracts/src/policies` (`/escalation-policies`), plus the people, schedules and channels the editor picks from;
 * paths are relative to the api base. ASSUMPTIONS, one place to change:
 *  - `repeat_pause_min` (Q-19: the pause before a repeat cycle, per policy, 0..1440) is a field of the contract: read from the policy and
 *    always sent next to `repeat_times`. A policy read without it (an older server) is taken with the contract default, 15.
 *  - `version` is read into PolicyRow (an older server without it: 0).
 *  - A step has `position`; steps are read in `position` order, written in array order. The LAST step stores `delay_min: 0` (R2).
 *  - A schedule target without `layer` is read as the primary layer; this screen always writes a layer.
 *  - GAP: the schedule has no overrides, vacations or layer restrictions in `GET /schedules`, and no `same_person_both_layers` flag. The simulation
 *    reads them as empty and as Q-40 "forbid"; the server's own simulate is the check (the "test incident" button compares the two).
 *  - People = `GET /orgs/{org}/members`; channels = `GET /channels` (a disabled channel is listed but marked).
 *  - `POST /escalation-policies/{id}/simulate {start_at}` answers [{at, targets}] and is used only to cross-check the local simulation.
 *  - Bindings ("where it applies", T-388) are edited here: create and every update send the WHOLE list (`bindings` replaces the stored
 *    one). Only a member without a scope limit edits, and only such a member gets every binding back (a limited one gets the bindings of
 *    the services they see), so the list sent is never a partial view: the editor freezes its right to edit at open (rights widened
 *    while it is open leave it read-only), and the list is cached per view ('full' / 'scoped'), so a widened scope reads it again. A binding of a kind or severity this client does not know makes
 *    the policy read-only, like an unknown target.
 *  - Services a binding may name = `GET /services` (every page, features/services `list`).
 */
export interface SimulatedStepRow {
  readonly at: number;
  readonly targets: readonly Target[];
}

export interface PoliciesSource {
  list(signal: AbortSignal): Promise<readonly PolicyRow[]>;
  directory(signal: AbortSignal): Promise<Directory>;
  /** The Idempotency-Key belongs to the user action (kept across retries of it). */
  create(input: PolicyWrite, idempotencyKey: string): Promise<PolicyRow>;
  update(id: string, input: PolicyWrite): Promise<PolicyRow>;
  /** The server's own simulation of a SAVED policy. */
  simulate(id: string, startAt: number, signal?: AbortSignal): Promise<readonly SimulatedStepRow[]>;
}


const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

export function readTarget(raw: unknown): Target | null {
  if (!isObject(raw) || typeof raw['id'] !== 'string' || raw['id'] === '') return null;
  const id = raw['id'];
  if (raw['type'] === 'user') return { type: 'user', userId: id };
  if (raw['type'] === 'channel') return { type: 'channel', channelId: id };
  if (raw['type'] === 'schedule') {
    const layer = raw['layer'];
    if (layer === undefined || layer === null || layer === 'primary') return { type: 'schedule', scheduleId: id, layer: 'primary' };
    if (layer === 'secondary') return { type: 'schedule', scheduleId: id, layer: 'secondary' };
  }
  return null;
}

/** `complete: false`: something in the list is not a binding this client can write back as it is. */
function readBindings(raw: unknown): { bindings: PolicyBinding[]; complete: boolean } {
  if (!Array.isArray(raw)) return { bindings: [], complete: false };
  let complete = true;
  const bindings = (raw as unknown[]).flatMap((b): PolicyBinding[] => {
    if (!isObject(b)) { complete = false; return []; }
    const field = (x: unknown, known: (s: string) => boolean): string | null => {
      if (x === null || x === undefined) return null;
      if (typeof x === 'string' && known(x)) return x;
      complete = false;
      return typeof x === 'string' ? x : null;
    };
    return [{
      serviceId: field(b['service_id'], (s) => s !== ''),
      checkKind: field(b['check_kind'], isCheckKind),
      severity: field(b['severity'], isBindingSeverity),
    }];
  });
  return { bindings, complete };
}

/** Tolerant reading of one policy; null when it is not a policy at all. An unknown target makes it read-only (never rewritten from a partial view). */
export function parsePolicy(raw: unknown): PolicyRow | null {
  const parsed = CLIENT_POLICY.safeParse(raw);
  if (!parsed.success) return null;
  const p = parsed.data;
  const pause = p.repeat_pause_min;
  let editable = true;
  const steps = [...p.steps].sort((a, b) => a.position - b.position);
  const levels = steps.map((s) => {
    const targets: Target[] = [];
    for (const t of s.targets) {
      const target = readTarget(t);
      if (target === null) editable = false;
      else targets.push(target);
    }
    return { delayMin: s.delay_min, targets };
  });
  const bound = readBindings(p.bindings);
  if (!bound.complete) editable = false;
  return {
    id: p.id,
    version: p.version ?? 1,
    name: p.name,
    repeatTimes: p.repeat_times,
    repeatPauseMin: pause !== undefined && Number.isInteger(pause) && pause >= 0 ? pause : DEFAULT_REPEAT_PAUSE_MIN,
    levels,
    bindings: bound.bindings,
    editable,
  };
}

export function parsePolicyList(raw: unknown): PolicyRow[] {
  if (!Array.isArray(raw)) throw new TypeError('policies: the answer is not a list');
  return (raw as unknown[]).flatMap((item) => {
    const row = parsePolicy(item);
    return row === null ? [] : [row];
  });
}

function parseOne(raw: unknown): PolicyRow {
  const row = parsePolicy(raw);
  if (row === null) throw new TypeError('policies: unreadable policy');
  return row;
}

function list<T>(raw: unknown, read: (item: unknown) => T | null, what: string): T[] {
  if (!Array.isArray(raw)) throw new TypeError(`${what}: the answer is not a list`);
  return (raw as unknown[]).flatMap((item) => {
    const v = read(item);
    return v === null ? [] : [v];
  });
}

/** What `simulate` of the engine reads: the schedule of the contract in the engine's words. */
export function engineSchedule(raw: unknown): ScheduleOption | null {
  const parsed = CLIENT_SCHEDULE.safeParse(raw);
  if (!parsed.success) return null;
  const s = parsed.data;
  const layers: Layer[] = s.layers.flatMap((l) => (l.kind === 'primary' || l.kind === 'secondary' ? [{ kind: l.kind, rotationDays: l.rotation_days, members: [...l.members], offsetDays: l.offset_days }] : []));
  const schedule: Schedule = {
    id: s.id,
    timezone: s.timezone,
    handoffDow: s.handoff_dow,
    handoffTime: s.handoff_time,
    anchorDate: s.anchor_date,
    rules: { samePersonBothLayers: 'forbid' },
    layers,
    overrides: [],
    vacations: [],
  };
  return { id: s.id, name: s.name, schedule };
}

function readPerson(raw: unknown): PersonOption | null {
  const parsed = CLIENT_MEMBER.safeParse(raw);
  if (!parsed.success) return null;
  return { id: parsed.data.user_id, name: parsed.data.name !== null && parsed.data.name !== '' ? parsed.data.name : parsed.data.email, role: parsed.data.role };
}

function readChannel(raw: unknown): ChannelOption | null {
  const parsed = CLIENT_CHANNEL.safeParse(raw);
  if (!parsed.success || !isObject(parsed.data)) return null;
  const c = parsed.data;
  return { id: String(c['id']), name: String(c['name']), type: String(c['type']), enabled: c['enabled'] !== false };
}

export function wireTarget(t: Target): CreateWire['steps'][number]['targets'][number] {
  if (t.type === 'user') return { type: 'user', id: t.userId };
  if (t.type === 'channel') return { type: 'channel', id: t.channelId };
  return { type: 'schedule', id: t.scheduleId, layer: t.layer };
}

/** The body of a create, also of every change (the whole policy, bindings included); the pause is always sent, never left to the server default. */
export type PolicyBody = CreateWire & Required<Pick<CreateWire, 'repeat_pause_min'>>;
/** Compile-time check: the same body is also a valid change. */
export const asUpdate = (b: PolicyBody): UpdateWire => b;

/** A binding in the contract's words. A value outside the contract is a defect of the caller (validation refuses it first): never sent. */
export function wireBinding(b: PolicyBinding): CreateWire['bindings'][number] {
  const kind = b.checkKind;
  const severity = b.severity;
  if (kind !== null && !isCheckKind(kind)) throw new TypeError('policies: a binding with an unknown kind of check');
  if (severity !== null && !isBindingSeverity(severity)) throw new TypeError('policies: a binding with an unknown severity');
  return { service_id: b.serviceId, check_kind: kind, severity };
}

export function wireBody(input: PolicyWrite): PolicyBody {
  return {
    name: input.name,
    repeat_times: input.repeatTimes,
    repeat_pause_min: input.repeatPauseMin,
    steps: input.levels.map((lv) => ({ delay_min: lv.delayMin, targets: lv.targets.map(wireTarget) })),
    bindings: input.bindings.map(wireBinding),
  };
}

function byName(a: ServiceOption, b: ServiceOption): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

export function createHttpPoliciesSource(api: ReturnType<typeof useApi>, orgId: string): PoliciesSource {
  const services = createHttpServicesSource(api);
  return {
    list: (signal) => api.request({ path: '/escalation-policies', signal, parse: parsePolicyList }),
    async directory(signal) {
      const [people, schedules, channels, serviceRows] = await Promise.all([
        api.request({ path: `/orgs/${encodeURIComponent(orgId)}/members`, signal, parse: (raw) => list(raw, readPerson, 'members') }),
        api.request({ path: '/schedules', signal, parse: (raw) => list(raw, engineSchedule, 'schedules') }),
        api.request({ path: '/channels', signal, parse: (raw) => list(raw, readChannel, 'channels') }),
        // every page; a list too long to read fails, never a silently short one
        services.list(null, signal),
      ]);
      const out: Directory = { people, schedules, channels, services: serviceRows.map((s) => ({ id: s.id, name: s.name })).sort(byName) };
      return out;
    },
    create: (input, idempotencyKey) => api.request({ method: 'POST', path: '/escalation-policies', idempotencyKey, body: wireBody(input), parse: parseOne }),
    update: (id, input) => api.request({ method: 'PATCH', path: `/escalation-policies/${encodeURIComponent(id)}`, body: wireBody(input), parse: parseOne }),
    simulate: (id, startAt, signal) =>
      api.request({
        method: 'POST',
        path: `/escalation-policies/${encodeURIComponent(id)}/simulate`,
        // a calculation, not a change: a fresh key per call is harmless (the server does not store it)
        idempotencyKey: api.newIdempotencyKey(),
        signal,
        body: { start_at: new Date(Math.floor(startAt / 1000) * 1000).toISOString() },
        parse: (raw) => {
          const parsed = CLIENT_SIMULATION.safeParse(raw);
          if (!parsed.success) throw new TypeError('policies: unreadable simulation');
          return parsed.data.flatMap((step) => {
            const at = Date.parse(step.at);
            const targets = step.targets.map(readTarget);
            return Number.isFinite(at) ? [{ at, targets: targets.flatMap((t) => (t === null ? [] : [t])) }] : [];
          });
        },
      }),
  };
}
