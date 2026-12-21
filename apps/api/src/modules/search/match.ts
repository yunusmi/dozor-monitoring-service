// The pure part of GET /search (X6, T-393): the text as it is matched, an incident number in it, the order of hits inside a kind, the
// expansion of an object into one hit per environment, and how the answer is shared between the kinds. No I/O: read.ts reads, the
// controller decides who sees what.
import { SEARCH_KINDS, type SearchHit, type SearchKind } from '@dozor/contracts/search';

/**
 * The text as it is matched: trimmed, lower case. The database lowers the stored names with `lower()` (its own collation); the labels of
 * checks are lowered here, so a letter whose lower case differs between the two (rare outside Latin and Cyrillic) may match in one only.
 */
export function needleOf(q: string): string {
  return q.trim().toLowerCase();
}

const NUMBER = /^(?:inc-?\s*|#)?(\d{1,9})$/i;

/** The incident number the text names (`147`, `#147`, `INC-147`, `inc 147`), or null. At most 9 digits: an int column never overflows. */
export function incidentNumberOf(needle: string): number | null {
  const match = NUMBER.exec(needle);
  if (match === null || match[1] === undefined) return null;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/** Whether `label` contains the needle (already lower case), and where: 0 is a match at the start. -1: no match. */
export function matchAt(label: string, needle: string): number {
  if (needle === '') return -1;
  return label.toLowerCase().indexOf(needle);
}

/** The order inside a kind: a label that starts with the text first, then by the label without regard to case, then by id. */
export function byMatch<T extends { readonly label: string; readonly id: string }>(needle: string): (a: T, b: T) => number {
  return (a, b) => {
    const pa = matchAt(a.label, needle) === 0 ? 0 : 1;
    const pb = matchAt(b.label, needle) === 0 ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const la = a.label.toLowerCase();
    const lb = b.label.toLowerCase();
    if (la !== lb) return la < lb ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
}

/**
 * The environments an object is shown in, as hits: those it is seen in (`seenIn`, in the order of the company), narrowed to the asked
 * one. An object seen in no environment (only possible for a caller of every environment: a new service) is one hit without an
 * environment, unless an environment was asked for.
 */
export function placesOf(seenIn: readonly string[], env: string | null): readonly (string | null)[] {
  if (env !== null) return seenIn.includes(env) ? [env] : [];
  return seenIn.length === 0 ? [null] : seenIn;
}

/**
 * How many hits of each kind the answer takes: every kind up to `perKind`, and when that is more than `limit`, one of each kind in
 * turn (in the order of the kinds) until `limit` is reached, so that a short answer still shows every kind that has hits.
 */
export function allocate(available: readonly number[], perKind: number, limit: number): number[] {
  const caps = available.map((n) => (Number.isSafeInteger(n) && n > 0 ? Math.min(n, Math.max(0, perKind)) : 0));
  const out = caps.map(() => 0);
  let left = Number.isSafeInteger(limit) && limit > 0 ? limit : 0;
  let moved = true;
  while (left > 0 && moved) {
    moved = false;
    for (let i = 0; i < caps.length && left > 0; i += 1) {
      if ((out[i] ?? 0) < (caps[i] ?? 0)) {
        out[i] = (out[i] ?? 0) + 1;
        left -= 1;
        moved = true;
      }
    }
  }
  return out;
}

export type HitsByKind = Readonly<Record<SearchKind, readonly SearchHit[]>>;

/**
 * The answer: the hits of every kind cut by `allocate`, grouped in the order of SEARCH_KINDS. `truncated` when a kind lost hits to the
 * cut, or when `incomplete` says a part was not searched (a long history, a kind read with one row more than it may show).
 */
export function assemble(hits: HitsByKind, perKind: number, limit: number, incomplete: boolean): { items: SearchHit[]; truncated: boolean } {
  const quotas = allocate(SEARCH_KINDS.map((kind) => hits[kind].length), perKind, limit);
  const items: SearchHit[] = [];
  let truncated = incomplete;
  SEARCH_KINDS.forEach((kind, i) => {
    const quota = quotas[i] ?? 0;
    const list = hits[kind];
    if (list.length > quota) truncated = true;
    items.push(...list.slice(0, quota));
  });
  return { items, truncated };
}
