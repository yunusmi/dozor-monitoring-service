// PagerDuty: services, on-call schedules and escalation policies, in the shapes of its REST API v2.
//  - an export file: `{services: [...], schedules: [...], escalation_policies: [...], users: [{id, email}]}` (the lists of the API);
//  - a URL import (the API base, `https://api.pagerduty.com`): the four lists page by page, then every schedule by its id (the list
//    answer has no layers). The key is sent as `Authorization: Token token=...`.
// Mapping (PRODUCT DECISIONS, listed in README.md and the report):
//  - a service becomes a Dozor service of type PAGERDUTY_SERVICE_TYPE with a row in the target environment and no address or check;
//  - a schedule is imported only with exactly one current layer (no end), without restricted hours, rotating in whole days: it becomes
//    a schedule with one primary layer; the zone, the anchor date, the handover day and time come from the virtual start of the
//    rotation in the zone of the schedule. Layered PagerDuty schedules (a later layer covers an earlier one) have no equivalent;
//  - an escalation policy becomes a policy: a rule is a step (its delay is how long the step waits, as in Dozor), `num_loops` the
//    repeats, schedule and user targets only; it is bound to the services of the same export that use it;
//  - people are matched by e-mail to members of the company (oncall.ts); nobody is invited.
import { FormatError, type Json, type JsonRecord, field, isRecord, list, num, rec, records, str } from './json.ts';
import { MAX_OBJECTS, PAGERDUTY_MAX_PAGES } from './limits.ts';
import { cleanName, type Discovery, type PlannedPolicy, type PlannedSchedule, type PlannedService, type PlannedTarget, type Skip, type SourceObject } from './model.ts';

/** PRODUCT PARAMETER: PagerDuty does not say what a service is; `server` is the generic type of Dozor. */
export const PAGERDUTY_SERVICE_TYPE = 'server';
/** Schedules read one by one in a URL import; more and the import is refused (too many objects at once). */
export const PAGERDUTY_MAX_SCHEDULES = 50;

const DAY_S = 86_400;
const ID = /^[A-Za-z0-9]{1,32}$/;
const WEEKDAYS: Readonly<Record<string, number>> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** The local date, ISO weekday and `HH:MM` of an instant in a zone, or null (unreadable instant or unknown zone). */
export function localParts(iso: string, zone: string): { readonly date: string; readonly dow: number; readonly time: string } | null {
  if (iso.length > 64 || zone.length > 100) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }).formatToParts(new Date(at));
  } catch {
    return null; // an unknown zone
  }
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  const dow = WEEKDAYS[part('weekday')];
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  const time = `${part('hour')}:${part('minute')}`;
  if (dow === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return null;
  return { date, dow, time };
}

const refId = (value: Json | undefined): string | undefined => (isRecord(value) ? str(value, 'id') : undefined);

function lists(docs: readonly Json[]): { services: JsonRecord[]; schedules: JsonRecord[]; policies: JsonRecord[]; users: JsonRecord[] } {
  const out = { services: [] as JsonRecord[], schedules: [] as JsonRecord[], policies: [] as JsonRecord[], users: [] as JsonRecord[] };
  for (const doc of docs) {
    if (!isRecord(doc)) throw new FormatError('wrong_source');
    const services = list(doc, 'services');
    const schedules = list(doc, 'schedules');
    const policies = list(doc, 'escalation_policies');
    if (services === undefined && schedules === undefined && policies === undefined) throw new FormatError('wrong_source');
    out.services.push(...records(services));
    out.schedules.push(...records(schedules));
    out.policies.push(...records(policies));
    out.users.push(...records(list(doc, 'users')));
  }
  return out;
}

type Planned<T> = { readonly plan: T } | { readonly skip: string };

function planSchedule(schedule: JsonRecord, object: SourceObject, emails: ReadonlyMap<string, string>): Planned<PlannedSchedule> {
  const sourceId = str(schedule, 'id') ?? '';
  const zone = str(schedule, 'time_zone') ?? '';
  const layers = records(list(schedule, 'schedule_layers')).filter((layer) => str(layer, 'end') === undefined);
  const [layer] = layers;
  if (layer === undefined || layers.length !== 1) return { skip: 'only a schedule with exactly one current layer is imported' };
  if ((list(layer, 'restrictions') ?? []).length > 0) return { skip: 'restricted on-call hours are not imported' };
  const turn = num(layer, 'rotation_turn_length_seconds');
  if (turn === undefined || turn % DAY_S !== 0 || turn / DAY_S < 1 || turn / DAY_S > 365) return { skip: 'the rotation is not a whole number of days (1 to 365)' };
  const start = localParts(str(layer, 'rotation_virtual_start') ?? str(layer, 'start') ?? '', zone);
  if (start === null) return { skip: 'the start of the rotation or the time zone cannot be read' };
  const memberEmails: string[] = [];
  for (const entry of records(list(layer, 'users'))) {
    const email = emails.get(refId(field(entry, 'user')) ?? '');
    if (email === undefined) return { skip: 'a person of the schedule has no e-mail address in the export' };
    memberEmails.push(email);
  }
  if (memberEmails.length === 0) return { skip: 'the schedule has nobody on it' };
  return { plan: { from: object, sourceId, name: object.name, timezone: zone, anchorDate: start.date, handoffDow: start.dow, handoffTime: start.time, layer: { rotationDays: turn / DAY_S, memberEmails } } };
}

function planPolicy(policy: JsonRecord, object: SourceObject, emails: ReadonlyMap<string, string>, serviceNames: readonly string[]): Planned<PlannedPolicy> {
  const steps: { delayMin: number; targets: PlannedTarget[] }[] = [];
  for (const rule of records(list(policy, 'escalation_rules'))) {
    const targets: PlannedTarget[] = [];
    for (const target of records(list(rule, 'targets'))) {
      const type = str(target, 'type') ?? '';
      const id = str(target, 'id') ?? '';
      if (type === 'schedule_reference' || type === 'schedule') targets.push({ type: 'schedule', sourceId: id });
      else if (type === 'user_reference' || type === 'user') {
        const email = emails.get(id);
        if (email === undefined) return { skip: 'a person of the policy has no e-mail address in the export' };
        targets.push({ type: 'user', email });
      } else return { skip: 'a target of the policy is neither a schedule nor a person' };
    }
    steps.push({ delayMin: num(rule, 'escalation_delay_in_minutes') ?? 0, targets });
  }
  if (steps.length === 0) return { skip: 'the policy has no rules' };
  return { plan: { from: object, name: object.name, repeatTimes: num(policy, 'num_loops') ?? 0, steps, serviceNames } };
}

export function discoverPagerDuty(docs: readonly Json[]): Discovery {
  const all = lists(docs);
  if (all.services.length + all.schedules.length + all.policies.length > MAX_OBJECTS) throw new FormatError('too_many_objects');
  const emails = new Map<string, string>();
  for (const user of all.users) {
    const id = str(user, 'id');
    const email = str(user, 'email');
    if (id !== undefined && email !== undefined && email.length <= 254) emails.set(id, email.toLowerCase());
  }
  const found: SourceObject[] = [];
  const skipped: Skip[] = [];
  const services: PlannedService[] = [];
  const nameOfService = new Map<string, string>();
  const servicesOfPolicy = new Map<string, string[]>();
  all.services.forEach((service, i) => {
    const object = { kind: 'service', name: cleanName(str(service, 'name'), `service ${String(i + 1)}`) };
    found.push(object);
    services.push({ from: [object], name: object.name, type: PAGERDUTY_SERVICE_TYPE, baseUrl: null, checks: [] });
    const id = str(service, 'id');
    if (id !== undefined) nameOfService.set(id, object.name);
    const policyId = refId(field(service, 'escalation_policy'));
    if (policyId !== undefined) servicesOfPolicy.set(policyId, [...(servicesOfPolicy.get(policyId) ?? []), object.name]);
  });
  const schedules: PlannedSchedule[] = [];
  all.schedules.forEach((schedule, i) => {
    const object = { kind: 'schedule', name: cleanName(str(schedule, 'name'), `schedule ${String(i + 1)}`) };
    found.push(object);
    const planned = planSchedule(schedule, object, emails);
    if ('skip' in planned) skipped.push({ ...object, reason: planned.skip });
    else schedules.push(planned.plan);
  });
  const policies: PlannedPolicy[] = [];
  all.policies.forEach((policy, i) => {
    const object = { kind: 'escalation_policy', name: cleanName(str(policy, 'name'), `policy ${String(i + 1)}`) };
    found.push(object);
    const id = str(policy, 'id') ?? '';
    const named = records(list(policy, 'services')).flatMap((ref) => {
      const name = nameOfService.get(str(ref, 'id') ?? '');
      return name === undefined ? [] : [name];
    });
    const bound = [...new Set([...named, ...(servicesOfPolicy.get(id) ?? [])])];
    const planned = planPolicy(policy, object, emails, bound);
    if ('skip' in planned) skipped.push({ ...object, reason: planned.skip });
    else policies.push(planned.plan);
  });
  return { found, services, schedules, policies, skipped };
}

/** One GET of the API, its answer parsed (sources.ts). */
export type Get = (path: string, headers: Readonly<Record<string, string>>) => Promise<Json>;

/** The four lists of a URL import, page by page, and every schedule with its layers; one document. */
export async function fetchPagerDuty(get: Get, token: string | undefined): Promise<Json[]> {
  const headers: Record<string, string> = { accept: 'application/vnd.pagerduty+json;version=2', ...(token === undefined ? {} : { authorization: `Token token=${token}` }) };
  const all = async (key: string): Promise<JsonRecord[]> => {
    const out: JsonRecord[] = [];
    for (let page = 0; page < PAGERDUTY_MAX_PAGES; page += 1) {
      const answer = await get(`/${key}?limit=100&offset=${String(page * 100)}`, headers);
      if (!isRecord(answer)) throw new FormatError('wrong_source');
      const items = list(answer, key);
      if (items === undefined) throw new FormatError('wrong_source');
      out.push(...records(items));
      if (field(answer, 'more') !== true) return out;
    }
    throw new FormatError('too_many_objects');
  };
  const services = await all('services');
  const policies = await all('escalation_policies');
  const users = await all('users');
  const listed = await all('schedules');
  if (listed.length > PAGERDUTY_MAX_SCHEDULES) throw new FormatError('too_many_objects');
  const schedules: JsonRecord[] = [];
  for (const schedule of listed) {
    const id = str(schedule, 'id') ?? '';
    // An id goes into the path: only the characters PagerDuty ids have.
    if (!ID.test(id)) throw new FormatError('wrong_source');
    const answer = await get(`/schedules/${id}`, headers);
    const detail = isRecord(answer) ? rec(answer, 'schedule') : undefined;
    if (detail !== undefined) schedules.push(detail);
  }
  return [{ services, escalation_policies: policies, users, schedules }];
}
