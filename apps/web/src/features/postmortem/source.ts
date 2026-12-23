import { toClient } from '@dozor/contracts/common';
import { IncidentDetail, Postmortem, PutPostmortemRequest, type POSTMORTEM_STATUSES } from '@dozor/contracts/incidents';
import { Member } from '@dozor/contracts/orgs';
import type { useApi } from '../../app/public';

/**
 * N3 (postmortem). API = `packages/contracts/src/incidents`: GET and PUT `/incidents/{id}/postmortem`, POST `.../postmortem/draft`, and
 * GET `/incidents/{id}` for the timeline. Paths are relative to the api base. The parts the contract leaves open are ASSUMED here, in one place:
 *
 *  1. No postmortem yet = GET answers 404. The screen then offers "start a draft" (an empty one) and "AI draft"; nothing is stored until the first PUT.
 *  2. `POST .../postmortem/draft` (AI) RETURNS a Postmortem with the sections filled in (status `draft`). It is a SUGGESTION: the screen puts it
 *     into the editor and the person saves it with PUT. (If the server stores it already, the first PUT simply overwrites it.) The model sees only
 *     this incident's data (BUSINESS_LOGIC 11); a company that turned AI off (or whose region has no provider) gets 409 `ai_unavailable`
 *     (T-082) and the screen says "AI is not available"; 403, 404 and 501 are still read the same way.
 *  3. The status moves by PUT {status, body, tasks}: draft -> review -> published, and review -> draft ("return for edits"). A published
 *     postmortem is read-only: the contract allows any status, but no rule says who may unpublish, so the screen does not offer it (open question).
 *  4. The contract has five text sections: summary, impact, root_cause, resolution, lessons. The mockup's "Что случилось / Почему / Что сработало хорошо"
 *     are summary, root_cause and lessons. A section `null`/missing is empty. Text is Markdown-ish plain text (paragraphs, "- " lists, **bold**, `code`,
 *     http(s) links) and is never rendered as HTML.
 *  5. A task has a title, an owner member id (names come from the members list, best effort: without it the owner is shown as "a member") and `done`.
 *     The mockup's tracker link (PAD-412) has no field in the contract: it is not shown. The AI draft cannot be told apart per section: the
 *     "AI draft" mark is shown on the sections of a postmortem that was just filled by the AI draft and not edited yet (a client-side hint only).
 *  6. The facts (duration, MTTA) come from the incident's own timestamps; "services affected" and "SLO budget" of the mockup have no field in the
 *     incident contract and are left out. The timeline is the incident's events (oldest first, first page only, 200).
 *  7. EXPORT is client-side: the postmortem is turned into Markdown (copy to the clipboard or download a .md file). Notion and Confluence both
 *     accept pasted or imported Markdown; there is no integration endpoint in the contract. Nothing is sent to a third party.
 *  8. PUT is idempotent (same body, same result) and needs no key; POST draft uses the key of the user action. 409 on PUT = somebody changed it
 *     meanwhile: the screen re-reads and tells the person. Roles: read = any member; write = engineer and above in the incident's environment
 *     (`postmortems.manage`, reach `environments`); the server decides again.
 */
export type PostmortemStatus = (typeof POSTMORTEM_STATUSES)[number];

export const SECTION_KEYS = ['summary', 'impact', 'rootCause', 'resolution', 'lessons'] as const;
export type SectionKey = (typeof SECTION_KEYS)[number];
export type Sections = Readonly<Record<SectionKey, string>>;

export const SECTION_LIMIT = 20_000;
export const TASK_LIMIT = 100;
export const TASK_TITLE_LIMIT = 300;

export interface PostmortemTaskRow {
  readonly title: string;
  readonly ownerId: string | null;
  readonly done: boolean;
}

export interface PostmortemRecord {
  readonly id: string;
  readonly incidentId: string;
  /** One of POSTMORTEM_STATUSES, or a string of a newer server (read-only on screen). */
  readonly status: string;
  readonly sections: Sections;
  readonly tasks: readonly PostmortemTaskRow[];
  readonly updatedAt: string;
}

export interface PostmortemInput {
  readonly status: PostmortemStatus;
  readonly sections: Sections;
  readonly tasks: readonly PostmortemTaskRow[];
}

export interface TimelineEntry {
  readonly id: string;
  readonly at: string;
  /** An event type of the contract, or a string of a newer server. */
  readonly type: string;
  /** A note or a status-page message, when the event has one. */
  readonly detail: string;
}

export interface IncidentContext {
  readonly id: string;
  readonly number: number;
  readonly title: string;
  readonly envId: string;
  readonly startedAt: string;
  readonly ackedAt: string | null;
  readonly resolvedAt: string | null;
  readonly events: readonly TimelineEntry[];
  /**
   * The server said AI is off for the company or its region (`ai_summary.state === 'unavailable'`, T-082): the screen hides its AI
   * controls (Q-13). Absent or false: shown; the 409 `ai_unavailable` of the draft stays the fallback.
   */
  readonly aiOff?: boolean;
}

export interface Person {
  readonly id: string;
  readonly name: string;
}

export interface PostmortemSource {
  context(incidentId: string, signal: AbortSignal): Promise<IncidentContext>;
  /** `null`: there is no postmortem yet (assumption 1). */
  get(incidentId: string, signal: AbortSignal): Promise<PostmortemRecord | null>;
  save(incidentId: string, input: PostmortemInput): Promise<PostmortemRecord>;
  /** The AI suggestion (assumption 2); the Idempotency-Key belongs to the user action. */
  draft(incidentId: string, idempotencyKey: string): Promise<PostmortemRecord>;
  /** Names of the members for the owner of a task; may fail or be empty (assumption 5). */
  people(signal: AbortSignal): Promise<readonly Person[]>;
}

export const EMPTY_SECTIONS: Sections = { summary: '', impact: '', rootCause: '', resolution: '', lessons: '' };

const CLIENT_POSTMORTEM = toClient(Postmortem);
const CLIENT_DETAIL = toClient(IncidentDetail);
const CLIENT_MEMBER = toClient(Member);

export function parsePostmortem(raw: unknown): PostmortemRecord {
  const p = CLIENT_POSTMORTEM.parse(raw);
  return {
    id: p.id,
    incidentId: p.incident_id,
    status: p.status,
    sections: {
      summary: p.body.summary ?? '',
      impact: p.body.impact ?? '',
      rootCause: p.body.root_cause ?? '',
      resolution: p.body.resolution ?? '',
      lessons: p.body.lessons ?? '',
    },
    tasks: p.tasks.map((t) => ({ title: t.title, ownerId: t.owner_id ?? null, done: t.done === true })),
    updatedAt: p.updated_at,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The one line of text an event carries: a note, a status-page message or a title of a group; otherwise none. */
function eventDetail(type: string, data: unknown): string {
  if (!isRecord(data)) return '';
  const pick = type === 'note' ? data['text'] : type === 'status_page' ? data['message'] : type === 'grouped' ? data['title'] : type === 'opened' ? data['reason'] : undefined;
  return typeof pick === 'string' ? pick : '';
}

export function parseContext(raw: unknown): IncidentContext {
  const d = CLIENT_DETAIL.parse(raw);
  return {
    id: d.id,
    number: d.number,
    title: d.title,
    envId: d.env_id,
    startedAt: d.started_at,
    ackedAt: d.acked_at,
    resolvedAt: d.resolved_at,
    events: d.events.map((e) => ({ id: e.id, at: e.at, type: e.type, detail: eventDetail(e.type, e.data) })),
    aiOff: isRecord(d.ai_summary) && d.ai_summary['state'] === 'unavailable',
  };
}

export function parsePeople(raw: unknown): Person[] {
  const list = isRecord(raw) && 'items' in raw ? raw['items'] : raw;
  if (!Array.isArray(list)) return [];
  const out: Person[] = [];
  for (const item of list as unknown[]) {
    const parsed = CLIENT_MEMBER.safeParse(item);
    if (parsed.success) out.push({ id: parsed.data.user_id, name: parsed.data.name ?? parsed.data.email });
  }
  return out;
}

/** The body the contract accepts (empty sections are left out). Tested against PutPostmortemRequest. */
export function toPutBody(input: PostmortemInput) {
  const body: Record<string, string> = {};
  const map: Record<SectionKey, string> = { summary: 'summary', impact: 'impact', rootCause: 'root_cause', resolution: 'resolution', lessons: 'lessons' };
  for (const key of SECTION_KEYS) if (input.sections[key] !== '') body[map[key]] = input.sections[key];
  return {
    status: input.status,
    body,
    tasks: input.tasks.map((t) => ({ title: t.title, owner_id: t.ownerId, done: t.done })),
  };
}

export const putBodyIsValid = (input: PostmortemInput): boolean => PutPostmortemRequest.safeParse(toPutBody(input)).success;

export function createHttpPostmortemSource(api: ReturnType<typeof useApi>, orgId: string): PostmortemSource {
  const inc = (id: string): string => `/incidents/${encodeURIComponent(id)}`;
  return {
    context: (id, signal) => api.request({ path: inc(id), signal, parse: parseContext }),
    get: async (id, signal) => {
      try {
        return await api.request({ path: `${inc(id)}/postmortem`, signal, parse: parsePostmortem });
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'status' in error && error.status === 404) return null;
        throw error;
      }
    },
    save: (id, input) => api.request({ method: 'PUT', path: `${inc(id)}/postmortem`, body: toPutBody(input), parse: parsePostmortem }),
    draft: (id, idempotencyKey) => api.request({ method: 'POST', path: `${inc(id)}/postmortem/draft`, idempotencyKey, parse: parsePostmortem }),
    people: (signal) => api.request({ path: `/orgs/${encodeURIComponent(orgId)}/members`, signal, parse: parsePeople }),
  };
}
