import { toClient } from '@dozor/contracts/common';
import { Policy as PolicyContract, SimulateResponse, type CreatePolicyRequest, type UpdatePolicyRequest } from '@dozor/contracts/policies';
import { Schedule as ScheduleContract } from '@dozor/contracts/oncall';
import { Member } from '@dozor/contracts/orgs';
import { Channel } from '@dozor/contracts/channels';
import type { Layer, Schedule } from '@dozor/core/oncall';
import type { useApi } from '../../app/public';
import { DEFAULT_REPEAT_PAUSE_MIN, type ChannelOption, type Directory, type PersonOption, type PolicyBinding, type PolicyRow, type PolicyWrite, type ScheduleOption, type Target } from './model';

/**
 * API of R2 = `packages/contracts/src/policies` (`/escalation-policies`), plus the people, schedules and channels the editor picks from;
 * paths are relative to the api base. ASSUMPTIONS, one place to change:
 *  - GAP: the contract has NO `repeat_pause_min` (Q-19: the pause before a repeat cycle is per policy, 0..1440, default 15). The screen reads it
 *    from the policy (a missing value = 15) and sends it as `repeat_pause_min` next to `repeat_times`. The server schema is a strictObject, so
 *    the contract must get this field before the HTTP source can save; the fake accepts it.
 *  - GAP: no `version` in the policy. The engine's `Policy.version` is 0 in the simulation (it is only used to compare snapshots).
 *  - A step has `position`; steps are read in `position` order, written in array order. The LAST step stores `delay_min: 0` (R2).
 *  - A schedule target without `layer` is read as the primary layer; this screen always writes a layer.
 *  - GAP: the schedule has no overrides, vacations or layer restrictions in `GET /schedules`, and no `same_person_both_layers` flag. The simulation
 *    reads them as empty and as Q-40 "forbid"; the server's own simulate is the check (the "test incident" button compares the two).
 *  - People = `GET /orgs/{org}/members`; channels = `GET /channels` (a disabled channel is listed but marked).
 *  - `POST /escalation-policies/{id}/simulate {start_at}` answers [{at, targets}] and is used only to cross-check the local simulation.
 *  - Bindings are shown read-only ("where it applies"); editing them is another screen.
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

const CLIENT_POLICY = toClient(PolicyContract);
const CLIENT_SCHEDULE = toClient(ScheduleContract);
const CLIENT_MEMBER = toClient(Member);
const CLIENT_CHANNEL = toClient(Channel);
const CLIENT_SIMULATION = toClient(SimulateResponse);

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

function readBindings(raw: unknown): PolicyBinding[] {
  if (!Array.isArray(raw)) return [];
  const str = (x: unknown): string | null => (typeof x === 'string' ? x : null);
  return (raw as unknown[]).flatMap((b) => (isObject(b) ? [{ serviceId: str(b['service_id']), checkKind: str(b['check_kind']), severity: str(b['severity']) }] : []));
}

/** Tolerant reading of one policy; null when it is not a policy at all. An unknown target makes it read-only (never rewritten from a partial view). */
export function parsePolicy(raw: unknown): PolicyRow | null {
  const parsed = CLIENT_POLICY.safeParse(raw);
  if (!parsed.success || !isObject(raw)) return null;
  const p = parsed.data;
  const pause = raw['repeat_pause_min'];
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
  return {
    id: p.id,
    name: p.name,
    repeatTimes: p.repeat_times,
    repeatPauseMin: typeof pause === 'number' && Number.isInteger(pause) && pause >= 0 ? pause : DEFAULT_REPEAT_PAUSE_MIN,
    levels,
    bindings: readBindings(p.bindings),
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
  return { id: parsed.data.user_id, name: parsed.data.name !== null && parsed.data.name !== '' ? parsed.data.name : parsed.data.email };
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

type CreateWire = typeof CreatePolicyRequest._zod.input;
type UpdateWire = typeof UpdatePolicyRequest._zod.input;
/** `repeat_pause_min` is NOT in the contract yet (Q-19; the contract change is T-124): the one field outside the schemas. */
export type PolicyBody = Omit<CreateWire, 'bindings'> & { readonly repeat_pause_min: number };
/** Compile-time check: the same body (without the extra field) is also a valid change. */
export const asUpdate = (b: Omit<PolicyBody, 'repeat_pause_min'>): UpdateWire => b;

export function wireBody(input: PolicyWrite): PolicyBody {
  return {
    name: input.name,
    repeat_times: input.repeatTimes,
    repeat_pause_min: input.repeatPauseMin,
    steps: input.levels.map((lv) => ({ delay_min: lv.delayMin, targets: lv.targets.map(wireTarget) })),
  };
}

export function createHttpPoliciesSource(api: ReturnType<typeof useApi>, orgId: string): PoliciesSource {
  return {
    list: (signal) => api.request({ path: '/escalation-policies', signal, parse: parsePolicyList }),
    async directory(signal) {
      const [people, schedules, channels] = await Promise.all([
        api.request({ path: `/orgs/${encodeURIComponent(orgId)}/members`, signal, parse: (raw) => list(raw, readPerson, 'members') }),
        api.request({ path: '/schedules', signal, parse: (raw) => list(raw, engineSchedule, 'schedules') }),
        api.request({ path: '/channels', signal, parse: (raw) => list(raw, readChannel, 'channels') }),
      ]);
      const out: Directory = { people, schedules, channels };
      return out;
    },
    // a new policy has no bindings yet: the contract asks for the field, an empty list is "applies nowhere until bound"
    create: (input, idempotencyKey) => api.request({ method: 'POST', path: '/escalation-policies', idempotencyKey, body: { ...wireBody(input), bindings: [] }, parse: parseOne }),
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
