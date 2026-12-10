// The page name (T-295): the public status answer carries it (`name` of PublicStatus, @dozor/contracts/public: customer text of 1..120
// characters, checked by the contract schema when the answer is read). It is shown as text only: Astro escapes `{name}`, never
// `set:html`. A page whose answer has no name (an API from before T-295, or a stored name the API cannot show) or whose status could
// not be read shows its slug, as before. An unknown page never gets a name: its answer is a 404 without one.
import { type ApiResult, getStatus, peekStatus, type PublicStatus } from './api';

/** The name without a status answer: the slug (the fallback of `nameOf` and `headerName`). */
export function pageName(slug: string): string {
  return slug;
}

/** The name a status answer gives a page: its `name`, else `fallback` (the slug) when it has none, is a 404 or a failure. */
export function nameOf(status: ApiResult<PublicStatus> | null, fallback: string): string {
  return status !== null && status.ok && status.data.name !== undefined ? status.data.name : fallback;
}

/**
 * The name of page `slug` for a page that does not read the status itself (subscribe, subscription): the status answer through the
 * read cache, so a fresh one (also the status page's) costs no request and a miss at most one per cache time. A status read that
 * failed a moment ago is not tried again. The status page uses `nameOf` on its own read. `fallback`: the slug.
 */
export async function headerName(slug: string, clientAddress: string | null, fallback: string = pageName(slug)): Promise<string> {
  const known = peekStatus(slug);
  return nameOf(known ?? (await getStatus(slug, clientAddress)), fallback);
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** The mark of the header: the first character the reader sees (a whole emoji or accented letter, never half of one), upper case. */
export function markOf(name: string): string {
  const first = graphemes.segment(name.trim())[Symbol.iterator]().next();
  return first.done === true ? '' : first.value.segment.toUpperCase();
}
