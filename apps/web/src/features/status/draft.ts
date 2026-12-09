import { Name, Slug } from '@dozor/contracts/common';
import { DomainName, MAX_COMPONENTS, StatusPageServerOptions } from '@dozor/contracts/status-pages';
import { readTemplate, readToggles, writeOptions, type OptionToggles, type PagePatch, type PageRow } from './source';

export interface DraftComponent {
  /** Stable key of the row in the editor (the server id, or a local one for a new component). */
  readonly key: string;
  readonly name: string;
  readonly serviceIds: readonly string[];
}
export interface Draft {
  readonly name: string;
  readonly slug: string;
  /** '' = no custom domain. */
  readonly domain: string;
  readonly components: readonly DraftComponent[];
  readonly toggles: OptionToggles;
  /** The text of the automatic update of a Critical incident (options.critical_message). */
  readonly template: string;
}

export function draftFromPage(page: PageRow): Draft {
  return {
    name: page.name,
    slug: page.slug,
    domain: page.customDomain ?? '',
    components: page.components.map((c) => ({ key: c.id, name: c.name, serviceIds: [...c.serviceIds] })),
    toggles: readToggles(page.options),
    template: readTemplate(page.options),
  };
}

export type DraftErrorKey = 'errorNameRequired' | 'errorNameLong' | 'errorSlug' | 'errorDomain' | 'errorComponentName' | 'errorTooMany' | 'errorTemplateRequired' | 'errorTemplateLong';
export interface DraftErrors {
  readonly name?: DraftErrorKey;
  readonly slug?: DraftErrorKey;
  readonly domain?: DraftErrorKey;
  /** By component key. */
  readonly components: Readonly<Record<string, DraftErrorKey>>;
  readonly tooMany?: DraftErrorKey;
  readonly template?: DraftErrorKey;
}

/** The domain as typed, made canonical: surrounding blanks and the case do not matter, a trailing dot of a DNS name is dropped. */
export function normalizeDomain(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.$/, '');
}

export function validate(draft: Draft): DraftErrors {
  const components: Record<string, DraftErrorKey> = {};
  for (const c of draft.components) {
    if (!Name.safeParse(c.name.trim()).success) components[c.key] = 'errorComponentName';
  }
  const errors: { name?: DraftErrorKey; slug?: DraftErrorKey; domain?: DraftErrorKey; tooMany?: DraftErrorKey; template?: DraftErrorKey } = {};
  const name = draft.name.trim();
  if (name === '') errors.name = 'errorNameRequired';
  else if (!Name.safeParse(name).success) errors.name = 'errorNameLong';
  if (!Slug.safeParse(draft.slug).success) errors.slug = 'errorSlug';
  const domain = normalizeDomain(draft.domain);
  if (domain !== '' && !DomainName.safeParse(domain).success) errors.domain = 'errorDomain';
  if (draft.components.length > MAX_COMPONENTS) errors.tooMany = 'errorTooMany';
  // the server checks the text with the same schema (422 otherwise); an option that is on needs a text, or nothing would be published
  if (!StatusPageServerOptions.safeParse({ critical_message: draft.template }).success) errors.template = 'errorTemplateLong';
  else if (draft.toggles.criticalTemplate && draft.template.trim() === '') errors.template = 'errorTemplateRequired';
  return { ...errors, components };
}

export function isValid(errors: DraftErrors): boolean {
  return errors.name === undefined && errors.slug === undefined && errors.domain === undefined && errors.tooMany === undefined && errors.template === undefined && Object.keys(errors.components).length === 0;
}

function sameTogglesOf(a: OptionToggles, b: OptionToggles): boolean {
  return a.autoStatus === b.autoStatus && a.criticalTemplate === b.criticalTemplate && a.subscriptions === b.subscriptions && a.showResponseTime === b.showResponseTime;
}
function sameComponents(draft: readonly DraftComponent[], page: PageRow): boolean {
  if (draft.length !== page.components.length) return false;
  return draft.every((c, i) => {
    const p = page.components[i];
    return p !== undefined && c.key === p.id && c.name.trim() === p.name && c.serviceIds.length === p.serviceIds.length && c.serviceIds.every((s, j) => s === p.serviceIds[j]);
  });
}

/** Only what differs from the saved page; empty: nothing to publish. Components and options are sent whole (the contract replaces them). */
export function patchOf(draft: Draft, page: PageRow): PagePatch {
  const patch: { name?: string; slug?: string; customDomain?: string | null; options?: Record<string, unknown>; components?: { name: string; serviceIds: readonly string[] }[] } = {};
  if (draft.name.trim() !== page.name) patch.name = draft.name.trim();
  if (draft.slug !== page.slug) patch.slug = draft.slug;
  const domain = normalizeDomain(draft.domain);
  if (domain !== (page.customDomain ?? '')) patch.customDomain = domain === '' ? null : domain;
  if (!sameTogglesOf(draft.toggles, readToggles(page.options)) || draft.template !== readTemplate(page.options)) patch.options = writeOptions(page.options, draft.toggles, draft.template);
  if (!sameComponents(draft.components, page)) patch.components = draft.components.map((c) => ({ name: c.name.trim(), serviceIds: [...c.serviceIds] }));
  return patch;
}

export function isDirty(draft: Draft, page: PageRow): boolean {
  return Object.keys(patchOf(draft, page)).length > 0;
}

export function move<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  if (to < 0 || to >= out.length || from === to) return out;
  const [item] = out.splice(from, 1);
  if (item !== undefined) out.splice(to, 0, item);
  return out;
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Did the saved page change in a field the editor shows (not only in something it never edits, like the verification time)? */
export function changedElsewhere(before: PageRow, after: PageRow): boolean {
  return !sameJson(draftFromPage(before), draftFromPage(after));
}

/**
 * The saved page moved from `before` to `after` under an open draft. A field the person did not touch follows the new page, so a later
 * publish never writes the old value back over somebody else's change; a field the person did touch keeps their edit.
 */
export function rebaseDraft(draft: Draft, before: PageRow, after: PageRow): Draft {
  const was = draftFromPage(before);
  const now = draftFromPage(after);
  const pick = <T,>(mine: T, old: T, fresh: T): T => (sameJson(mine, old) ? fresh : mine);
  return {
    name: pick(draft.name, was.name, now.name),
    slug: pick(draft.slug, was.slug, now.slug),
    domain: pick(draft.domain, was.domain, now.domain),
    components: pick(draft.components, was.components, now.components),
    toggles: {
      autoStatus: pick(draft.toggles.autoStatus, was.toggles.autoStatus, now.toggles.autoStatus),
      criticalTemplate: pick(draft.toggles.criticalTemplate, was.toggles.criticalTemplate, now.toggles.criticalTemplate),
      subscriptions: pick(draft.toggles.subscriptions, was.toggles.subscriptions, now.toggles.subscriptions),
      showResponseTime: pick(draft.toggles.showResponseTime, was.toggles.showResponseTime, now.toggles.showResponseTime),
    },
    template: pick(draft.template, was.template, now.template),
  };
}

export type ConflictField = 'name' | 'slug' | 'domain' | 'components' | 'options';

/** Fields the person edited AND somebody else changed to a different value: the edit wins, and the person is told which ones. */
export function conflictFields(draft: Draft, before: PageRow, after: PageRow): ConflictField[] {
  const was = draftFromPage(before);
  const now = draftFromPage(after);
  const clash = (mine: unknown, old: unknown, fresh: unknown): boolean => !sameJson(mine, old) && !sameJson(old, fresh) && !sameJson(mine, fresh);
  const out: ConflictField[] = [];
  if (clash(draft.name, was.name, now.name)) out.push('name');
  if (clash(draft.slug, was.slug, now.slug)) out.push('slug');
  if (clash(draft.domain, was.domain, now.domain)) out.push('domain');
  if (clash(draft.components, was.components, now.components)) out.push('components');
  if (clash(draft.toggles, was.toggles, now.toggles) || clash(draft.template, was.template, now.template)) out.push('options');
  return out;
}
